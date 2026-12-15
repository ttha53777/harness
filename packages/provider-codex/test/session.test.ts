import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkEventStream } from "@harness/agent-host";
import type { AgentEvent, AgentRequest, RuntimePolicy } from "@harness/protocol";
import { beforeAll, describe, expect, it } from "vitest";

import { CodexSession, codexPolicy, failureFromTurnError } from "../src/index.ts";

let fakeCodex: string;

beforeAll(async () => {
  const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
  const dir = await mkdtemp(join(tmpdir(), "harness-fake-codex-"));
  fakeCodex = join(dir, "codex");
  const script = join(import.meta.dirname, "fake-app-server.ts");
  await writeFile(fakeCodex, `#!/bin/sh\nexec "${process.execPath}" "${tsxCli}" "${script}"\n`);
  await chmod(fakeCodex, 0o755);
});

const ask: RuntimePolicy = { mode: "ask", interaction: "default" };

async function open(scenario: string): Promise<CodexSession> {
  return CodexSession.open(
    { sessionId: "s1", cwd: tmpdir(), policy: ask },
    { binaryPath: fakeCodex, env: { PATH: process.env.PATH ?? "", FAKE_SCENARIO: scenario } },
  );
}

async function drive(
  session: CodexSession,
  answer: (request: AgentRequest) => Promise<void> | void = () => {},
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of session.events) {
    events.push(event);
    if (event.type === "request.updated" && event.request.status === "pending") await answer(event.request);
    if (event.type === "turn.ended") void session.close();
  }
  return events;
}

const last = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) =>
  events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type).at(-1);

describe("CodexSession against a scripted app-server", () => {
  it("runs an approved command and streams the answer", async () => {
    const session = await open("approval");
    expect(session.nativeId).toBe("thread-1");
    await session.startTurn({ turnId: "t1", text: "Clean up" });
    const events = await drive(session, (request) => session.respond(request.id, { decision: "accept" }));

    expect(checkEventStream(events)).toEqual([]);
    expect(events.find((e) => e.type === "request.updated")).toMatchObject({
      request: { kind: "approval", subject: "command", command: "rm -rf build", reason: "Clean the build" },
    });
    const items = events.filter((e) => e.type === "item.updated");
    expect(items.find((e) => e.item.id === "cmd-1" && e.item.status === "completed")).toMatchObject({
      item: { kind: "command", output: "removed build\n", exitCode: 0 },
    });
    expect(events.filter((e) => e.type === "output.delta" && e.itemId === "msg-1").map((e) => (e as { chunk: string }).chunk).join("")).toBe("Done.");
    expect(last(events, "usage.updated")).toMatchObject({ usage: { inputTokens: 20, outputTokens: 10, contextWindow: 200000 } });
    expect(last(events, "turn.ended")).toMatchObject({ turnId: "t1", status: "completed" });
  });

  it("tells Codex a declined command was declined", async () => {
    const session = await open("approval");
    await session.startTurn({ turnId: "t1", text: "Clean up" });
    const events = await drive(session, (request) => session.respond(request.id, { decision: "decline" }));
    expect(checkEventStream(events)).toEqual([]);
    expect(events.filter((e) => e.type === "item.updated" && e.item.id === "cmd-1").at(-1)).toMatchObject({
      item: { status: "declined" },
    });
  });

  it("answers Codex's questions by question id", async () => {
    const session = await open("question");
    await session.startTurn({ turnId: "t1", text: "Set up storage" });
    const events = await drive(session, (request) => {
      expect(request).toMatchObject({ kind: "question", questions: [{ id: "db", text: "Which database?" }] });
      return session.respond(request.id, { answers: { db: ["Postgres"] } });
    });
    expect(checkEventStream(events)).toEqual([]);
    expect(events.find((e) => e.type === "item.updated" && e.item.kind === "agent-message")).toMatchObject({
      item: { text: "Using Postgres." },
    });
  });

  it("interrupts a running turn", async () => {
    const session = await open("interrupt");
    await session.startTurn({ turnId: "t1", text: "Wait" });
    const events: AgentEvent[] = [];
    for await (const event of session.events) {
      events.push(event);
      if (event.type === "item.updated" && event.item.kind === "command" && event.item.status === "in-progress") {
        await session.interrupt();
      }
      if (event.type === "turn.ended") void session.close();
    }
    expect(checkEventStream(events)).toEqual([]);
    expect(last(events, "turn.ended")).toMatchObject({ status: "interrupted" });
  });

  it("reports a usage limit as such", async () => {
    const session = await open("usage-limit");
    await session.startTurn({ turnId: "t1", text: "Go" });
    const events = await drive(session, (request) => session.respond(request.id, { decision: "accept" }));
    expect(checkEventStream(events)).toEqual([]);
    expect(last(events, "turn.ended")).toMatchObject({ status: "failed", failure: { kind: "usage-limit" } });
  });

  it("ends the turn as failed when Codex exits", async () => {
    const session = await open("crash");
    await session.startTurn({ turnId: "t1", text: "Build" });
    const events: AgentEvent[] = [];
    for await (const event of session.events) events.push(event);
    expect(checkEventStream(events)).toEqual([]);
    expect(last(events, "turn.ended")).toMatchObject({ status: "failed", reusable: false, failure: { kind: "process-exit" } });
    expect(events.at(-1)).toMatchObject({ type: "session.updated", status: "error" });
  });
});

describe("policy and failures", () => {
  it("keeps Codex's workspace sandbox in every mode", () => {
    expect(codexPolicy({ mode: "ask", interaction: "default" })).toEqual({ approvalPolicy: "untrusted", sandbox: "workspace-write" });
    expect(codexPolicy({ mode: "auto-edit", interaction: "default" })).toEqual({ approvalPolicy: "on-request", sandbox: "workspace-write" });
    expect(codexPolicy({ mode: "full-auto", interaction: "default" })).toEqual({ approvalPolicy: "never", sandbox: "workspace-write" });
    expect(() => codexPolicy({ mode: "ask", interaction: "plan" })).toThrow(/plan mode/);
  });

  it("classifies Codex errors", () => {
    const error = (info: unknown) => ({ message: "x", codexErrorInfo: info, additionalDetails: null, misalignment: null }) as never;
    expect(failureFromTurnError(error("unauthorized")).kind).toBe("auth");
    expect(failureFromTurnError(error({ httpConnectionFailed: { httpStatusCode: 502 } })).kind).toBe("network");
    expect(failureFromTurnError(error("someFutureError")).kind).toBe("provider");
  });
});
