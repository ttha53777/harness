import { checkEventStream } from "@harness/agent-host";
import type { AgentEvent, AgentRequest } from "@harness/protocol";
import { describe, expect, it } from "vitest";

import { ClaudeSession, type ClaudeSessionDeps } from "../src/index.ts";
import type { CanUseTool, Options, PermissionResult, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

/**
 * A scripted stand-in for the SDK's `query`. Each test drives it: the script
 * receives the options (for canUseTool) and the prompts, and yields messages.
 */
type Script = (ctx: {
  options: Options;
  nextPrompt: () => Promise<SDKUserMessage | undefined>;
  interrupted: () => boolean;
}) => AsyncGenerator<SDKMessage>;

function fakeQuery(script: Script): NonNullable<ClaudeSessionDeps["query"]> {
  return (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
    const prompts = prompt[Symbol.asyncIterator]();
    let interrupted = false;
    const generator = script({
      options,
      nextPrompt: async () => {
        const next = await prompts.next();
        return next.done ? undefined : next.value;
      },
      interrupted: () => interrupted,
    });
    return Object.assign(generator, {
      interrupt: async () => {
        interrupted = true;
        return undefined;
      },
      setPermissionMode: async () => undefined,
      close: () => void generator.return(undefined),
    });
  }) as unknown as NonNullable<ClaudeSessionDeps["query"]>;
}

const SESSION = "11111111-1111-4111-8111-111111111111";
const init = { type: "system", subtype: "init", session_id: SESSION, model: "claude-test", cwd: "/w" } as unknown as SDKMessage;
const toolUse = (id: string, command: string) =>
  ({
    type: "assistant",
    parent_tool_use_id: null,
    uuid: `a-${id}`,
    session_id: SESSION,
    message: { id: `msg-${id}`, content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
  }) as unknown as SDKMessage;
const toolResult = (id: string, text: string, isError = false) =>
  ({
    type: "user",
    parent_tool_use_id: null,
    session_id: SESSION,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }] },
  }) as unknown as SDKMessage;
const say = (id: string, text: string) =>
  ({
    type: "assistant",
    parent_tool_use_id: null,
    uuid: `a-${id}`,
    session_id: SESSION,
    message: { id, content: [{ type: "text", text }] },
  }) as unknown as SDKMessage;
const result = (subtype = "success", extra: Record<string, unknown> = {}) =>
  ({
    type: "result",
    subtype,
    is_error: subtype !== "success",
    usage: { input_tokens: 10, output_tokens: 5 },
    total_cost_usd: 0.001,
    session_id: SESSION,
    ...extra,
  }) as unknown as SDKMessage;

async function askTool(options: Options, toolName: string, input: Record<string, unknown>, toolUseID: string) {
  const controller = new AbortController();
  return (options.canUseTool as CanUseTool)(toolName, input, {
    signal: controller.signal,
    toolUseID,
    requestId: `req-${toolUseID}`,
    title: "Claude wants to run rm -rf build",
    suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "rm:*" }], behavior: "allow", destination: "localSettings" }],
  });
}

function open(script: Script): ClaudeSession {
  return new ClaudeSession(
    { sessionId: "s1", cwd: "/w", policy: { mode: "ask", interaction: "default" } },
    { binaryPath: "/usr/bin/false", env: {}, query: fakeQuery(script) },
  );
}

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
