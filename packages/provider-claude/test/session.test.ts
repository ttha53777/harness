import { checkEventStream } from "@harness/agent-host";
import type { AgentEvent, AgentRequest } from "@harness/protocol";
import { describe, expect, it } from "vitest";

import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";

import type { ClaudeSession } from "../src/index.ts";
import { askTool, init, open, result, say, SESSION, toolResult, toolUse } from "./fake-query.ts";

/** Collects events, answering each pending request with `answer`. */
async function drive(
  session: ClaudeSession,
  answer: (request: AgentRequest) => Promise<void> | void,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of session.events) {
    events.push(event);
    if (event.type === "request.updated" && event.request.status === "pending") await answer(event.request);
    if (event.type === "turn.ended") void session.close();
  }
  return events;
}

describe("ClaudeSession", () => {
  it("declines a command with the user's note and marks it declined", async () => {
    let permission: PermissionResult | null | undefined;
    const session = open(async function* ({ options, nextPrompt }) {
      await nextPrompt();
      yield init;
      yield toolUse("tu1", "rm -rf build");
      permission = await askTool(options, "Bash", { command: "rm -rf build" }, "tu1");
      yield toolResult("tu1", "The user declined", true);
      yield say("m2", "Understood, I won't delete it.");
      yield result();
      await nextPrompt();
    });
    await session.startTurn({ turnId: "t1", text: "Clean up" });
    const events = await drive(session, (request) =>
      session.respond(request.id, { decision: "decline", note: "Keep the build folder." }),
    );

    expect(permission).toMatchObject({ behavior: "deny", toolUseID: "tu1" });
    expect(permission?.behavior === "deny" && permission.message).toContain("Keep the build folder.");
    expect(checkEventStream(events)).toEqual([]);
    const request = events.filter((e) => e.type === "request.updated").at(-1);
    expect(request).toMatchObject({ request: { status: "resolved", decision: "decline", command: "rm -rf build" } });
    const command = events.filter((e) => e.type === "item.updated" && e.item.id === "tu1").at(-1);
    expect(command).toMatchObject({ item: { kind: "command", status: "declined" } });
    expect(session.nativeId).toBe(SESSION);
  });

  it("keeps 'allow for this session' grants in the session only", async () => {
    let permission: PermissionResult | null | undefined;
    const session = open(async function* ({ options, nextPrompt }) {
      await nextPrompt();
      yield init;
      yield toolUse("tu1", "rm -rf build");
      permission = await askTool(options, "Bash", { command: "rm -rf build" }, "tu1");
      yield toolResult("tu1", "");
      yield result();
      await nextPrompt();
    });
    await session.startTurn({ turnId: "t1", text: "Clean up" });
    await drive(session, (request) => session.respond(request.id, { decision: "accept-for-session" }));
    expect(permission).toMatchObject({
      behavior: "allow",
      updatedPermissions: [{ type: "addRules", destination: "session" }],
    });
  });

  it("cancels an open request and ends the turn as interrupted on Stop", async () => {
    let permission: PermissionResult | null | undefined;
    const session = open(async function* ({ options, nextPrompt, interrupted }) {
      await nextPrompt();
      yield init;
      yield toolUse("tu1", "sleep 100");
      permission = await askTool(options, "Bash", { command: "sleep 100" }, "tu1");
      yield result(interrupted() ? "error_during_execution" : "success", { terminal_reason: "aborted_tools" });
      await nextPrompt();
    });
    await session.startTurn({ turnId: "t1", text: "Wait" });
    const events = await drive(session, () => session.interrupt());
    expect(permission?.behavior).toBe("deny");
    expect(checkEventStream(events)).toEqual([]);
    expect(events.find((e) => e.type === "request.updated" && e.request.status !== "pending")).toMatchObject({
      request: { status: "cancelled" },
    });
    expect(events.find((e) => e.type === "turn.ended")).toMatchObject({ status: "interrupted" });
  });

  it("ends the turn as failed when the agent process dies", async () => {
    const session = open(async function* ({ nextPrompt }) {
      await nextPrompt();
      yield init;
      yield toolUse("tu1", "make");
      throw new Error("Claude Code process exited with code 1");
    });
    await session.startTurn({ turnId: "t1", text: "Build" });
    const events: AgentEvent[] = [];
    for await (const event of session.events) events.push(event);
    expect(checkEventStream(events)).toEqual([]);
    expect(events.find((e) => e.type === "turn.ended")).toMatchObject({
      status: "failed",
      reusable: false,
      failure: { kind: "process-exit" },
    });
    expect(events.at(-1)).toMatchObject({ type: "session.updated", status: "error" });
  });

  it("answers Claude's multiple-choice questions keyed by question text", async () => {
    let permission: PermissionResult | null | undefined;
    const questions = [
      { question: "Which database?", header: "Database", multiSelect: false, options: [{ label: "SQLite", description: "Local" }, { label: "Postgres", description: "Server" }] },
    ];
    const session = open(async function* ({ options, nextPrompt }) {
      await nextPrompt();
      yield init;
      permission = await (options.canUseTool as CanUseTool)("AskUserQuestion", { questions }, {
        signal: new AbortController().signal,
        toolUseID: "tu-q",
        requestId: "req-q",
      });
      yield result();
      await nextPrompt();
    });
    await session.startTurn({ turnId: "t1", text: "Set up storage" });
    const events = await drive(session, (request) => {
      expect(request).toMatchObject({ kind: "question", questions: [{ text: "Which database?", options: [{ label: "SQLite" }, { label: "Postgres" }] }] });
      return session.respond(request.id, { answers: { "0": ["SQLite"] } });
    });
    expect(checkEventStream(events)).toEqual([]);
    expect(permission).toMatchObject({ behavior: "allow", updatedInput: { answers: { "Which database?": "SQLite" } } });
  });

  it("refuses a second turn while one runs", async () => {
    const session = open(async function* ({ nextPrompt }) {
      await nextPrompt();
      yield init;
      await nextPrompt();
    });
    await session.startTurn({ turnId: "t1", text: "One" });
    await expect(session.startTurn({ turnId: "t2", text: "Two" })).rejects.toThrow(/already running/);
    await session.close();
  });
});
