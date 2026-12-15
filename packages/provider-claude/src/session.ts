import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";

import { AsyncQueue, killGroup, spawnGroup, TextTail } from "@harness/agent-host";
import type {
  AgentEvent,
  AgentRequest,
  AgentSession,
  RequestAnswer,
  RuntimePolicy,
  SessionOptions,
  UserTurn,
} from "@harness/protocol";
import { turnInput } from "@harness/protocol";
import {
  query as sdkQuery,
  type CanUseTool,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type SettingSource,
  type SpawnedProcess,
  type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";

import { ClaudeEventMapper } from "./mapper.ts";
import {
  approvalRequest,
  ASK_USER_QUESTION,
  claudeMode,
  permissionResult,
  questionRequest,
  questionResult,
} from "./permissions.ts";

export interface ClaudeSessionDeps {
  /** The user's own `claude` executable. Harness never runs a bundled copy. */
  readonly binaryPath: string;
  readonly env: Record<string, string>;
  /** Which settings files Claude Code loads. Recordings use none, to keep fixtures free of personal config. */
  readonly settingSources?: SettingSource[];
  /** Taps every raw SDK message, for recording fixtures. */
  readonly onSdkMessage?: (message: SDKMessage) => void;
  /** Taps every permission prompt, in order with the messages, for recording fixtures. */
  readonly onPermission?: (call: { toolName: string; input: Record<string, unknown>; toolUseID: string }) => void;
  /** Replaces the SDK's `query`, for tests. */
  readonly query?: typeof sdkQuery;
}

interface PendingRequest {
  readonly request: AgentRequest;
  readonly resolve: (answer: RequestAnswer | undefined) => void;
}

/**
 * One Claude Code conversation. A single long-lived `query()` runs in
 * streaming-input mode: prompts are pushed into a queue, so a message sent
 * while a turn runs reaches that turn, and the permission mode can change
 * without restarting the process.
 */
export class ClaudeSession implements AgentSession {
  readonly #events = new AsyncQueue<AgentEvent>();
  readonly #prompts = new AsyncQueue<SDKUserMessage>();
  readonly #pending = new Map<string, PendingRequest>();
  readonly #children = new Set<ChildProcess>();
  readonly #stderr = new TextTail();
  readonly #mapper: ClaudeEventMapper;
  readonly #query: Query;
  readonly #pumped: Promise<void>;
  #nativeId: string;
  #closed = false;
  #steerCount = 0;

  constructor(options: SessionOptions, private readonly deps: ClaudeSessionDeps) {
    this.#nativeId = options.resume?.nativeId ?? randomUUID();
    this.#mapper = new ClaudeEventMapper(options.cwd);
    const mode = claudeMode(options.policy);
    const sdkOptions: Options = {
      cwd: options.cwd,
      pathToClaudeCodeExecutable: deps.binaryPath,
      env: deps.env,
      ...mode,
      includePartialMessages: true,
      canUseTool: this.#canUseTool,
      settingSources: deps.settingSources ?? ["user", "project", "local"],
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        ...(options.instructions === undefined ? {} : { append: options.instructions }),
      },
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.resume === undefined ? { sessionId: this.#nativeId } : { resume: options.resume.nativeId }),
      spawnClaudeCodeProcess: (spawnOptions) => this.#spawn(spawnOptions),
    };
    this.#query = (deps.query ?? sdkQuery)({ prompt: this.#prompts, options: sdkOptions });
    this.#emit({ type: "session.updated", status: "starting", nativeId: this.#nativeId });
    this.#pumped = this.#pump();
  }

  get nativeId(): string {
    return this.#nativeId;
  }

  get events(): AsyncIterable<AgentEvent> {
    return this.#events;
  }

  /** The tail of the CLI's stderr, for logs. May hold private text: never show it verbatim. */
  get diagnostics(): string {
    return this.#stderr.text;
  }

  async startTurn(turn: UserTurn): Promise<void> {
    if (this.#closed) throw new Error("This Claude session is closed.");
    if (this.#mapper.turnId !== undefined) throw new Error("A turn is already running. Steer it or wait for it to end.");
    this.#mapper.beginTurn(turn.turnId);
    this.#emit({ type: "turn.started", turnId: turn.turnId });
    this.#emit({ type: "session.updated", status: "running" });
    this.#emit({
      type: "item.updated",
      item: { id: `${turn.turnId}:prompt`, turnId: turn.turnId, kind: "user-message", status: "completed", text: turn.text },
    });
    this.#prompts.push(userMessage(turnInput(turn)));
  }

  async steer(text: string): Promise<void> {
    const turnId = this.#mapper.turnId;
    if (turnId === undefined) throw new Error("No turn is running. Start a new turn instead.");
    this.#emit({
      type: "item.updated",
      item: { id: `${turnId}:steer:${++this.#steerCount}`, turnId, kind: "user-message", status: "completed", text },
    });
    this.#prompts.push(userMessage(text));
  }

  async interrupt(): Promise<void> {
    if (this.#mapper.turnId === undefined) return;
    this.#mapper.markInterrupted();
    for (const [id] of this.#pending) this.#settle(id, undefined);
    await this.#query.interrupt();
  }

  async respond(requestId: string, answer: RequestAnswer): Promise<void> {
    if (!this.#pending.has(requestId)) throw new Error(`No open request ${requestId}.`);
    this.#settle(requestId, answer);
  }

  async setPolicy(policy: RuntimePolicy): Promise<void> {
    await this.#query.setPermissionMode(claudeMode(policy).permissionMode);
  }

  async close(): Promise<void> {
    if (this.#closed) return this.#pumped;
    this.#closed = true;
    for (const [id] of this.#pending) this.#settle(id, undefined);
    this.#prompts.end();
    this.#query.close();
    await Promise.all([...this.#children].map((child) => killGroup(child)));
    await this.#pumped;
  }

  // -------------------------------------------------------------------------

  #emit(event: AgentEvent): void {
    if (event.type === "turn.ended") {
      // Requests must settle before their turn ends.
      for (const [id, pending] of this.#pending) {
        if (pending.request.turnId === event.turnId) this.#settle(id, undefined);
      }
    }
    if (event.type === "session.updated" && event.nativeId) this.#nativeId = event.nativeId;
    this.#events.push(event);
    if (event.type === "turn.ended") this.#events.push({ type: "session.updated", status: "ready" });
  }

  async #pump(): Promise<void> {
    let failure: string | undefined;
    try {
      for await (const message of this.#query) {
        this.deps.onSdkMessage?.(message);
        for (const event of this.#mapper.map(message)) this.#emit(event);
      }
    } catch (error) {
      failure = this.#closed ? undefined : error instanceof Error ? error.message : String(error);
    }
    const ended = this.#mapper.endForProcessExit(
      this.#closed ? "The session was closed." : (failure ?? "Claude Code exited unexpectedly."),
    );
    for (const event of ended) this.#emit(event);
    this.#events.push({
      type: "session.updated",
      status: failure ? "error" : "stopped",
      ...(failure ? { detail: "Claude Code stopped unexpectedly." } : {}),
    });
    this.#events.end();
  }

  #settle(requestId: string, answer: RequestAnswer | undefined): void {
    const pending = this.#pending.get(requestId);
    if (!pending) return;
    this.#pending.delete(requestId);
    pending.resolve(answer);
  }

  readonly #canUseTool: CanUseTool = async (toolName, toolInput, options) => {
    this.deps.onPermission?.({ toolName, input: toolInput, toolUseID: options.toolUseID });
    const turnId = this.#mapper.turnId;
    if (turnId === undefined) {
      return { behavior: "deny", message: "No turn is running.", toolUseID: options.toolUseID };
    }
    const id = randomUUID();
    const request =
      toolName === ASK_USER_QUESTION
        ? questionRequest({ id, turnId, toolInput, itemId: options.toolUseID })
        : approvalRequest({ id, turnId, toolName, toolInput, options });

    const answer = await new Promise<RequestAnswer | undefined>((resolve) => {
      this.#pending.set(id, { request, resolve });
      options.signal.addEventListener("abort", () => this.#settle(id, undefined), { once: true });
      this.#events.push({ type: "request.updated", request });
      this.#events.push({ type: "session.updated", status: "waiting" });
    });

    if (answer === undefined) {
      this.#events.push({ type: "request.updated", request: { ...request, status: "cancelled" } });
      this.#mapper.markDeclined(options.toolUseID);
      return { behavior: "deny", message: "The request was cancelled.", toolUseID: options.toolUseID };
    }

    if (request.kind === "question") {
      this.#events.push({
        type: "request.updated",
        request: { ...request, status: "resolved", ...("answers" in answer ? { answers: answer.answers } : {}) },
      });
      this.#events.push({ type: "session.updated", status: "running" });
      return questionResult({ request, toolInput, toolUseID: options.toolUseID, answer });
    }

    const decision = "decision" in answer ? answer.decision : "decline";
    this.#events.push({ type: "request.updated", request: { ...request, status: "resolved", decision } });
    this.#events.push({ type: "session.updated", status: "running" });
    if (decision === "decline" || decision === "cancel") this.#mapper.markDeclined(options.toolUseID);
    return permissionResult({
      toolName,
      toolInput,
      toolUseID: options.toolUseID,
      answer,
      ...(options.suggestions === undefined ? {} : { suggestions: options.suggestions }),
    });
  };

  /** Runs the CLI as its own process group, so Stop ends everything it started. */
  #spawn(options: SpawnOptions): SpawnedProcess {
    const child = spawnGroup(options.command, options.args, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: options.env as NodeJS.ProcessEnv,
    });
    this.#children.add(child);
    child.once("exit", () => this.#children.delete(child));
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => this.#stderr.append(chunk));
    options.signal?.addEventListener("abort", () => void killGroup(child), { once: true });
    return {
      stdin: child.stdin!,
      stdout: child.stdout!,
      get killed() {
        return child.killed;
      },
      get exitCode() {
        return child.exitCode;
      },
      get signalCode() {
        return child.signalCode;
      },
      kill: (signal) => {
        if (child.pid === undefined) return false;
        try {
          process.kill(-child.pid, signal);
          return true;
        } catch {
          return child.kill(signal);
        }
      },
      on: ((event: "exit" | "error", listener: (...args: any[]) => void) => {
        child.on(event, listener);
      }) as SpawnedProcess["on"],
      once: ((event: "exit" | "error", listener: (...args: any[]) => void) => {
        child.once(event, listener);
      }) as SpawnedProcess["once"],
      off: ((event: "exit" | "error", listener: (...args: any[]) => void) => {
        child.off(event, listener);
      }) as SpawnedProcess["off"],
    };
  }
}

function userMessage(text: string): SDKUserMessage {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
}
