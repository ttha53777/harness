import { mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { AgentEvent, AgentRequest, AgentSession, RuntimeMode, TurnItem } from "@harness/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AcpProvider, AcpSession, type AcpAgentSpec } from "../src/index.ts";

const FAKE = fileURLToPath(new URL("./fake-agent.mjs", import.meta.url));

const spec: AcpAgentSpec = {
  id: "fake",
  label: "Fake",
  executable: "node",
  knownLocations: [],
  args: [FAKE],
  installHint: "",
  installUrl: "",
  instructionsFile: "FAKE.md",
  login: { label: "Sign in", args: ["login"] },
  modes: { ask: ["default"], "auto-edit": ["autoEdit"], "full-auto": ["yolo"] },
};

class Recorder {
  readonly events: AgentEvent[] = [];
  constructor(session: AgentSession) {
    void (async () => {
      for await (const event of session.events) this.events.push(event);
    })();
  }
  async until(ok: (events: AgentEvent[]) => boolean, what: string): Promise<AgentEvent[]> {
    for (let i = 0; i < 500; i++) {
      if (ok(this.events)) return this.events;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${what}: ${JSON.stringify(this.events.map((e) => e.type))}`);
  }
  items(): TurnItem[] {
    const byId = new Map<string, TurnItem>();
    for (const event of this.events) if (event.type === "item.updated") byId.set(event.item.id, event.item);
    return [...byId.values()];
  }
  pending(): AgentRequest | undefined {
    return this.events.findLast((e): e is AgentEvent & { type: "request.updated" } => e.type === "request.updated" && e.request.status === "pending")?.request;
  }
}

const ended = (events: AgentEvent[]) => events.some((e) => e.type === "turn.ended");

describe("ACP adapter", () => {
  let cwd: string;
  let log: string;
  let session: AcpSession | undefined;

  beforeEach(async () => {
    cwd = await realpath(await mkdtemp(join(tmpdir(), "harness-acp-")));
    log = join(cwd, "..", `acp-log-${Math.random().toString(36).slice(2)}.jsonl`);
  });
  afterEach(async () => {
    await session?.close();
    session = undefined;
  });

  const deps = (env: Record<string, string> = {}) => ({
    spec,
    binaryPath: process.execPath,
    env: { PATH: process.env.PATH ?? "", FAKE_ACP_LOG: log, ...env },
  });
  const open = async (mode: RuntimeMode = "ask", extra: { model?: string; resume?: string } = {}) => {
    session = await AcpSession.open(
      {
        sessionId: "h-1",
        cwd,
        policy: { mode, interaction: "default" },
        ...(extra.model ? { model: extra.model } : {}),
        ...(extra.resume ? { resume: { nativeId: extra.resume } } : {}),
      },
      deps(),
    );
    return new Recorder(session);
  };
  const received = async () =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown>; result?: unknown });

  it("opens a session in the worktree and streams a turn", async () => {
    const rec = await open();
    expect(session!.nativeId).toBe("s-1");
    await session!.startTurn({ turnId: "t1", text: "hi", note: "context for the agent" });
    await rec.until(ended, "the turn");
    const items = rec.items();
    expect(items.map((item) => item.kind)).toEqual(["user-message", "reasoning", "agent-message"]);
    expect(items[0]).toMatchObject({ text: "hi" });
    expect(items[1]).toMatchObject({ text: "Considering.", status: "completed" });
    expect(items[2]).toMatchObject({ text: "Hello world", status: "completed" });
    expect(rec.events.filter((e) => e.type === "output.delta").map((e) => (e as { chunk: string }).chunk)).toEqual(["Considering.", "Hello ", "world"]);
    expect(rec.events).toContainEqual({ type: "plan.updated", turnId: "t1", steps: [{ text: "Say hello", status: "in-progress" }] });
    expect(rec.events).toContainEqual({ type: "usage.updated", turnId: "t1", usage: { inputTokens: 1200, contextWindow: 200000, costUsd: 0.01 } });
    expect(rec.events.find((e) => e.type === "turn.ended")).toEqual({ type: "turn.ended", turnId: "t1", status: "completed", reusable: true });

    const sent = await received();
    expect(sent.find((m) => m.method === "session/new")?.params).toEqual({ cwd, mcpServers: [] });
    // The note reaches the agent ahead of the user's words.
    const prompt = sent.find((m) => m.method === "session/prompt")?.params as { prompt: Array<{ text: string }> };
    expect(prompt.prompt[0]!.text).toBe("<harness-note>\ncontext for the agent\n</harness-note>\n\nhi");
    // No file system or terminal offered: the agent uses its own tools.
    expect(sent.find((m) => m.method === "initialize")?.params).toMatchObject({ clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
  });

  it("asks the user before a command, and passes the answer back", async () => {
    const rec = await open();
    await session!.startTurn({ turnId: "t1", text: "ask please" });
    await rec.until(() => rec.pending() !== undefined, "the approval");
    const request = rec.pending()!;
    expect(request).toMatchObject({
      kind: "approval",
      subject: "command",
      title: "Fake wants to run a command",
      command: "make test",
      itemId: "t-1",
      options: ["accept", "accept-for-session", "decline"],
    });
    expect(rec.events).toContainEqual({ type: "session.updated", status: "waiting" });
    await session!.respond(request.id, { decision: "accept-for-session" });
    await rec.until(ended, "the turn");
    expect(rec.items().find((item) => item.id === "t-1")).toMatchObject({ kind: "command", command: "make test", output: "ran with always", exitCode: 0, status: "completed" });
    expect(rec.events).toContainEqual({ type: "request.updated", request: { ...request, status: "resolved", decision: "accept-for-session" } });
  });

  it("declines with the agent's reject option", async () => {
    const rec = await open();
    await session!.startTurn({ turnId: "t1", text: "ask" });
    await rec.until(() => rec.pending() !== undefined, "the approval");
    await session!.respond(rec.pending()!.id, { decision: "decline" });
    await rec.until(ended, "the turn");
    expect(rec.items().find((item) => item.id === "t-1")).toMatchObject({ status: "failed" });
    expect((await received()).find((m) => m.method === undefined && (m.result as { outcome?: unknown })?.outcome)?.result).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
  });

  it("stops a turn: open questions are cancelled and the turn is interrupted", async () => {
    const rec = await open();
    await session!.startTurn({ turnId: "t1", text: "ask" });
    await rec.until(() => rec.pending() !== undefined, "the approval");
    await session!.interrupt();
    await rec.until(ended, "the turn");
    expect(rec.events.find((e) => e.type === "turn.ended")).toMatchObject({ status: "interrupted" });
    expect(rec.events.findLast((e) => e.type === "request.updated")).toMatchObject({ request: { status: "cancelled" } });
  });

  it("interrupts a long-running turn and marks its tools stopped", async () => {
    const rec = await open();
    await session!.startTurn({ turnId: "t1", text: "hang" });
    await rec.until((events) => events.some((e) => e.type === "item.updated" && e.item.id === "t-hang"), "the tool");
    await session!.interrupt();
    await rec.until(ended, "the turn");
    expect(rec.items().find((item) => item.id === "t-hang")).toMatchObject({ kind: "tool-call", title: "Thinking hard", status: "failed" });
    expect((await received()).some((m) => m.method === "session/cancel")).toBe(true);
  });

  it("shows the agent's edits as file changes", async () => {
    const rec = await open();
    await session!.startTurn({ turnId: "t1", text: "edit it" });
    await rec.until(ended, "the turn");
    const change = rec.items().find((item) => item.id === "t-2");
    expect(change).toMatchObject({ kind: "file-change", status: "completed", changes: [{ path: join(cwd, "notes.txt"), kind: "add" }] });
    expect(await readFile(join(cwd, "notes.txt"), "utf8")).toBe("new\n");
  });

  it("uses the agent's own modes and model choices", async () => {
    const rec = await open("full-auto", { model: "m2" });
    await rec.until((events) => events.some((e) => e.type === "session.updated" && e.status === "ready"), "ready");
    const sent = await received();
    expect(sent.find((m) => m.method === "session/set_mode")?.params).toEqual({ sessionId: "s-1", modeId: "yolo" });
    expect(sent.find((m) => m.method === "session/set_config_option")?.params).toEqual({ sessionId: "s-1", configId: "model", value: "m2" });
    await session!.setPolicy!({ mode: "auto-edit", interaction: "default" });
    expect((await received()).filter((m) => m.method === "session/set_mode").at(-1)?.params).toEqual({ sessionId: "s-1", modeId: "autoEdit" });
  });

  it("asks nothing of the agent's modes in ask mode, where it starts", async () => {
    await open("ask");
    expect((await received()).some((m) => m.method === "session/set_mode")).toBe(false);
  });

  it("resumes a saved session without replaying its history", async () => {
    const rec = await open("ask", { resume: "s-old" });
    expect(session!.nativeId).toBe("s-old");
    await rec.until((events) => events.some((e) => e.type === "session.updated" && e.status === "ready"), "ready");
    expect(rec.items()).toEqual([]);
    expect((await received()).find((m) => m.method === "session/load")?.params).toMatchObject({ sessionId: "s-old", cwd });
  });

  it("reports sign-in failures as auth failures", async () => {
    const rec = await open();
    await session!.startTurn({ turnId: "t1", text: "needs auth" });
    await rec.until(ended, "the turn");
    expect(rec.events.find((e) => e.type === "turn.ended")).toMatchObject({ status: "failed", failure: { kind: "auth" } });
  });

  it("fails a refusal", async () => {
    const rec = await open();
    await session!.startTurn({ turnId: "t1", text: "refuse" });
    await rec.until(ended, "the turn");
    expect(rec.events.find((e) => e.type === "turn.ended")).toMatchObject({ status: "failed", failure: { kind: "provider", message: "Fake declined to continue." } });
  });

  it("ends the session when the agent exits", async () => {
    const rec = await open();
    await session!.close();
    session = undefined;
    await rec.until((events) => events.some((e) => e.type === "session.updated" && e.status === "stopped"), "stopped");
  });

  describe("provider", () => {
    const provider = (env: Record<string, string> = {}) =>
      new AcpProvider({ ...spec, executable: "node", args: [FAKE] }, { binaryPath: process.execPath, env: { FAKE_ACP_LOG: log, ...env } });

    it("reads capabilities from the handshake", async () => {
      const caps = await provider().capabilities();
      expect(caps).toMatchObject({ resume: true, steer: false, images: true, modes: ["ask", "auto-edit", "full-auto"], models: [] });
      // No session was opened to find out.
      expect((await received()).some((m) => m.method === "session/new")).toBe(false);
    });

    it("is usable but unchecked when the agent can't report sign-in", async () => {
      const status = await provider().status();
      expect(status.install).toMatchObject({ kind: "installed", path: process.execPath });
      expect(status.auth).toMatchObject({ kind: "unchecked", methods: [{ id: "cli", label: "Sign in" }] });
    });

    it("asks the agent when it can report sign-in", async () => {
      expect((await provider({ FAKE_ACP_AUTH: "authenticated" }).status()).auth).toEqual({ kind: "signed-in", method: "cli", account: "someone@example.com" });
      expect((await provider({ FAKE_ACP_AUTH: "unauthenticated" }).status()).auth).toMatchObject({ kind: "signed-out" });
    });

    it("signs in by running the agent's own command in a terminal", async () => {
      const flow = await provider().auth.login("cli");
      expect(flow).toMatchObject({ kind: "terminal", command: { file: process.execPath, args: ["login"] } });
    });

    it("reports an agent that isn't installed", async () => {
      const missing = new AcpProvider({ ...spec, executable: "harness-no-such-agent", knownLocations: [] });
      expect((await missing.status()).install).toEqual({ kind: "not-installed", installHint: "" });
    });
  });
});
