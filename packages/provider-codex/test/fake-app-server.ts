/**
 * A scripted stand-in for `codex app-server`, for tests. Every frame it sends
 * is typed against Codex's generated protocol, so it cannot drift from the
 * real schema without failing the typecheck. FAKE_SCENARIO picks the script.
 */
import { createInterface } from "node:readline";

import type { ServerNotification } from "../src/generated/ServerNotification.ts";
import type { ServerRequest } from "../src/generated/ServerRequest.ts";
import type { ThreadItem } from "../src/generated/v2/ThreadItem.ts";
import type { Thread } from "../src/generated/v2/Thread.ts";
import type { Turn } from "../src/generated/v2/Turn.ts";

const scenario = process.env.FAKE_SCENARIO ?? "approval";
const THREAD = "thread-1";
const TURN = "codex-turn-1";

const lines = createInterface({ input: process.stdin });
const waiting = new Map<string | number, (message: Record<string, unknown>) => void>();
let nextServerRequest = 900;

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
function notify(notification: ServerNotification): void {
  send(notification);
}
function ask(request: Omit<ServerRequest, "id">): Promise<Record<string, unknown>> {
  const id = nextServerRequest++;
  send({ ...request, id });
  return new Promise((resolve) => waiting.set(id, resolve));
}

const thread = { id: THREAD, model: "gpt-test" } as unknown as Thread;
const turn = (status: Turn["status"], error: Turn["error"] = null): Turn =>
  ({ id: TURN, clientTurnId: null, rootTurnId: null, items: [], itemsView: "full", status, error, startedAt: 0, completedAt: null, durationMs: null }) as unknown as Turn;
const command = (status: "inProgress" | "completed" | "declined" | "failed", output: string | null): ThreadItem =>
  ({
    type: "commandExecution",
    id: "cmd-1",
    command: "rm -rf build",
    cwd: "/w",
    processId: null,
    source: "agent",
    status,
    commandActions: [],
    aggregatedOutput: output,
    exitCode: status === "completed" ? 0 : null,
    durationMs: null,
    pluginId: null,
    scriptPath: null,
  }) as unknown as ThreadItem;
const message = (text: string): ThreadItem =>
  ({ type: "agentMessage", id: "msg-1", text, phase: null, memoryCitation: null, delivery: null, questions: null, moderation: null }) as unknown as ThreadItem;

async function runTurn(): Promise<void> {
  notify({ method: "turn/started", params: { threadId: THREAD, turn: turn("inProgress") } });

  if (scenario === "crash") {
    notify({ method: "item/started", params: { item: command("inProgress", null), threadId: THREAD, turnId: TURN, startedAtMs: 0 } });
    process.exit(3);
  }

  if (scenario === "question") {
    const reply = await ask({
      method: "item/tool/requestUserInput",
      params: {
        threadId: THREAD,
        turnId: TURN,
        itemId: "q-1",
        isBlocking: true,
        autoResolutionMs: null,
        questions: [{ id: "db", header: "Database", question: "Which database?", isOther: false, isSecret: false, options: [{ label: "SQLite", description: "Local" }, { label: "Postgres", description: "Server" }] }],
      },
    });
    const picked = ((reply.result as { answers: Record<string, { answers: string[] }> }).answers.db?.answers ?? []).join(",");
    notify({ method: "item/completed", params: { item: message(`Using ${picked}.`), threadId: THREAD, turnId: TURN, completedAtMs: 0 } });
    notify({ method: "turn/completed", params: { threadId: THREAD, turn: turn("completed") } });
    return;
  }

  notify({ method: "item/started", params: { item: command("inProgress", null), threadId: THREAD, turnId: TURN, startedAtMs: 0 } });

  if (scenario === "interrupt") {
    await new Promise<void>((resolve) => (onInterrupt = resolve));
    notify({ method: "item/completed", params: { item: command("failed", "terminated"), threadId: THREAD, turnId: TURN, completedAtMs: 0 } });
    notify({ method: "turn/completed", params: { threadId: THREAD, turn: turn("interrupted") } });
    return;
  }

  const reply = await ask({
    method: "item/commandExecution/requestApproval",
    params: { kind: "exec", threadId: THREAD, turnId: TURN, itemId: "cmd-1", startedAtMs: 0, environmentId: null, command: "rm -rf build", cwd: "/w", reason: "Clean the build" } as unknown as Extract<ServerRequest, { method: "item/commandExecution/requestApproval" }>["params"],
  });
  const decision = (reply.result as { decision: string }).decision;
  if (decision === "accept" || decision === "acceptForSession") {
    notify({ method: "item/commandExecution/outputDelta", params: { threadId: THREAD, turnId: TURN, itemId: "cmd-1", delta: "removed build\n" } });
    notify({ method: "item/completed", params: { item: command("completed", "removed build\n"), threadId: THREAD, turnId: TURN, completedAtMs: 0 } });
  } else {
    notify({ method: "item/completed", params: { item: command("declined", null), threadId: THREAD, turnId: TURN, completedAtMs: 0 } });
  }
  notify({ method: "item/started", params: { item: message(""), threadId: THREAD, turnId: TURN, startedAtMs: 0 } });
  notify({ method: "item/agentMessage/delta", params: { threadId: THREAD, turnId: TURN, itemId: "msg-1", delta: "Done" } });
  notify({ method: "item/agentMessage/delta", params: { threadId: THREAD, turnId: TURN, itemId: "msg-1", delta: "." } });
  notify({ method: "item/completed", params: { item: message("Done."), threadId: THREAD, turnId: TURN, completedAtMs: 0 } });
  notify({
    method: "thread/tokenUsage/updated",
    params: {
      threadId: THREAD,
      turnId: TURN,
      tokenUsage: {
        total: { totalTokens: 30, inputTokens: 20, cachedInputTokens: 5, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 },
        last: { totalTokens: 30, inputTokens: 20, cachedInputTokens: 5, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 },
        modelContextWindow: 200000,
      },
    },
  });
  if (scenario === "usage-limit") {
    notify({ method: "error", params: { error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded", additionalDetails: null, misalignment: null }, willRetry: false, threadId: THREAD, turnId: TURN } });
    notify({ method: "turn/completed", params: { threadId: THREAD, turn: turn("failed", { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded", additionalDetails: null, misalignment: null }) } });
    return;
  }
  notify({ method: "turn/completed", params: { threadId: THREAD, turn: turn("completed") } });
}

let onInterrupt: () => void = () => {};

lines.on("line", (line) => {
  const message = JSON.parse(line) as Record<string, unknown>;
  if (message.id !== undefined && message.method === undefined) {
    waiting.get(message.id as number)?.(message);
    return;
  }
  switch (message.method) {
    case "initialize":
      send({ id: message.id, result: { userAgent: "fake", codexHome: "/tmp/fake", platformFamily: "unix", platformOs: "macos" } });
      return;
    case "thread/start":
    case "thread/resume":
      send({ id: message.id, result: { thread, model: "gpt-test" } });
      return;
    case "turn/start":
      send({ id: message.id, result: { turn: turn("inProgress") } });
      void runTurn();
      return;
    case "turn/interrupt":
      send({ id: message.id, result: {} });
      onInterrupt();
      return;
    default:
      if (message.id !== undefined) send({ id: message.id, result: {} });
  }
});
