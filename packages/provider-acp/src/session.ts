import { randomUUID } from "node:crypto";

import type {
  ContentBlock,
  InitializeResponse,
  NewSessionResponse,
  PermissionOption,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionModeState,
  SessionNotification,
  SessionUpdate,
  ToolCallContent,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import { AsyncQueue, spawnGroup } from "@harness/agent-host";
import {
  turnInput,
  type AgentEvent,
  type AgentRequest,
  type AgentSession,
  type Decision,
  type Failure,
  type FileChange,
  type ItemStatus,
  type RequestAnswer,
  type RuntimePolicy,
  type SessionOptions,
  type TurnItem,
  type UserTurn,
} from "@harness/protocol";

import type { AcpAgentSpec } from "./registry.ts";
import { AcpClosedError, AcpConnection, AcpRpcError, type IncomingRequest } from "./rpc.ts";

/** ACP's error for "sign in first". */
export const AUTH_REQUIRED = -32000;
export const PROTOCOL_VERSION = 1;

export interface AcpSessionDeps {
  readonly spec: AcpAgentSpec;
  readonly binaryPath: string;
  readonly env: Record<string, string>;
}

/** Starts the agent in ACP mode and completes the handshake. */
export async function connect(deps: AcpSessionDeps, cwd?: string): Promise<{ rpc: AcpConnection; info: InitializeResponse }> {
  const child = spawnGroup(deps.binaryPath, [...deps.spec.args], { env: deps.env, ...(cwd === undefined ? {} : { cwd }) });
  const rpc = new AcpConnection(child, deps.spec.label);
  try {
    const info = await rpc.request<InitializeResponse>(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        // The agent edits files and runs commands with its own tools, in the
        // session's worktree, under its own sandbox and permission prompts.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "harness", title: "Harness", version: "0.0.0" },
      },
      { timeoutMs: 30_000 },
    );
    if (info.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`${deps.spec.label} speaks ACP version ${info.protocolVersion}; Harness speaks ${PROTOCOL_VERSION}. Update ${deps.spec.label}.`);
    }
    return { rpc, info };
  } catch (error) {
    await rpc.close();
    if (error instanceof AcpClosedError) {
      throw new Error(`${deps.spec.label} didn't start in ACP mode. It may be too old: update it and try again.`);
    }
    throw error;
  }
}

/** Picks the agent's session mode for a runtime mode, when it has one. */
export function modeFor(spec: AcpAgentSpec, modes: SessionModeState | null | undefined, mode: RuntimePolicy["mode"]): string | undefined {
  if (!modes) return undefined;
  const available = new Set(modes.availableModes.map((candidate) => candidate.id));
  return spec.modes[mode]?.find((id) => available.has(id));
}

const STATUS: Record<string, ItemStatus> = { pending: "in-progress", in_progress: "in-progress", completed: "completed", failed: "failed" };

function textOf(block: ContentBlock | undefined): string {
  if (!block) return "";
  if (block.type === "text") return block.text;
  if (block.type === "resource_link") return block.uri;
  if (block.type === "resource" && "text" in block.resource) return block.resource.text;
  return "";
}

function contentText(content: ReadonlyArray<ToolCallContent> | null | undefined): string {
  return (content ?? [])
    .map((entry) => (entry.type === "content" ? textOf(entry.content) : ""))
    .filter(Boolean)
    .join("\n");
}

function diffsOf(content: ReadonlyArray<ToolCallContent> | null | undefined): FileChange[] {
  return (content ?? []).flatMap((entry) =>
    entry.type === "diff"
      ? [{ path: entry.path, kind: entry.oldText === null || entry.oldText === undefined ? ("add" as const) : ("modify" as const), diff: unifiedDiff(entry.path, entry.oldText ?? "", entry.newText) }]
      : [],
  );
}

/** A whole-file diff: enough for the transcript; the review pane reads git. */
function unifiedDiff(path: string, oldText: string, newText: string): string {
  const before = oldText === "" ? [] : oldText.replace(/\n$/, "").split("\n");
  const after = newText === "" ? [] : newText.replace(/\n$/, "").split("\n");
  return [
    `--- ${oldText === "" ? "/dev/null" : `a/${path}`}`,
    `+++ b/${path}`,
    `@@ -${before.length ? 1 : 0},${before.length} +${after.length ? 1 : 0},${after.length} @@`,
    ...before.map((line) => `-${line}`),
    ...after.map((line) => `+${line}`),
  ].join("\n");
}

function commandOf(call: { title?: string | null; rawInput?: unknown }): string {
  const input = call.rawInput as { command?: unknown } | undefined;
  if (typeof input?.command === "string") return input.command;
  if (Array.isArray(input?.command)) return (input.command as unknown[]).join(" ");
  return call.title ?? "";
}

interface ToolState {
  kind: string | null | undefined;
  title: string;
  name: string | null | undefined;
  status: ItemStatus;
  rawInput: unknown;
  content: ToolCallContent[];
  locations: ReadonlyArray<{ path: string }>;
}

interface Turn {
  readonly id: string;
  /** The message or thought being streamed, ended when anything else happens. */
  stream: { readonly id: string; readonly kind: "agent-message" | "reasoning"; text: string } | undefined;
}

interface PendingPermission {
  readonly request: AgentRequest & { kind: "approval" };
  readonly options: ReadonlyArray<PermissionOption>;
  readonly resolve: (response: RequestPermissionResponse) => void;
}

export class AcpSession implements AgentSession {
  readonly #events = new AsyncQueue<AgentEvent>();
  readonly #tools = new Map<string, ToolState>();
  readonly #pending = new Map<string, PendingPermission>();
  #sessionId: string | undefined;
  #modes: SessionModeState | null | undefined;
  #turn: Turn | undefined;
  #closing = false;
  /** While loading a saved session the agent replays its history; Harness already has it. */
  #replaying = false;

  private constructor(
    private readonly deps: AcpSessionDeps,
    private readonly rpc: AcpConnection,
    private readonly info: InitializeResponse,
    private readonly options: SessionOptions,
  ) {}

  static async open(options: SessionOptions, deps: AcpSessionDeps): Promise<AcpSession> {
    const { rpc, info } = await connect(deps, options.cwd);
    const session = new AcpSession(deps, rpc, info, options);
    try {
      await session.#start();
      return session;
    } catch (error) {
      await rpc.close();
      if (error instanceof AcpRpcError && error.code === AUTH_REQUIRED) {
        throw new Error(`${deps.spec.label} isn't signed in. Sign in from Agents, then try again.`);
      }
      throw error;
    }
  }

  get nativeId(): string | undefined {
    return this.#sessionId;
  }

  get events(): AsyncIterable<AgentEvent> {
    return this.#events;
  }

  async #start(): Promise<void> {
    this.rpc.onNotification((method, params) => {
      if (method === "session/update") this.#onUpdate(params as SessionNotification);
    });
    this.rpc.onRequest((request) => this.#onRequest(request));
    void this.rpc.closed.then((error) => this.#onClosed(error.message));

    const { cwd } = this.options;
    const caps = this.info.agentCapabilities;
    const systemPrompt =
      this.options.instructions && caps?.sessionCapabilities?.systemPrompt
        ? { systemPrompt: { mode: "append", content: [{ type: "text", text: this.options.instructions }] } }
        : {};
    let response: Pick<NewSessionResponse, "modes"> | undefined;
    const resume = this.options.resume?.nativeId;
    if (resume && caps?.sessionCapabilities?.resume) {
      response = await this.rpc.request("session/resume", { sessionId: resume, cwd, mcpServers: [], ...systemPrompt }, { timeoutMs: 60_000 });
      this.#sessionId = resume;
    } else if (resume && caps?.loadSession) {
      this.#replaying = true;
      try {
        response = await this.rpc.request("session/load", { sessionId: resume, cwd, mcpServers: [], ...systemPrompt }, { timeoutMs: 60_000 });
      } finally {
        this.#replaying = false;
      }
      this.#sessionId = resume;
    }
    if (!this.#sessionId) {
      const created = await this.rpc.request<NewSessionResponse>("session/new", { cwd, mcpServers: [], ...systemPrompt }, { timeoutMs: 60_000 });
      this.#sessionId = created.sessionId;
      response = created;
      if (this.options.model) await this.#setModel(created, this.options.model);
    }
    this.#modes = response?.modes;
    await this.#applyMode(this.options.policy.mode);
    this.#emit({ type: "session.updated", status: "ready", nativeId: this.#sessionId, ...(this.options.model ? { model: this.options.model } : {}) });
  }

  async #setModel(response: NewSessionResponse, model: string): Promise<void> {
    const option = response.configOptions?.find((candidate) => candidate.category === "model" && candidate.type === "select");
    if (!option) return;
    await this.rpc.request("session/set_config_option", { sessionId: this.#sessionId, configId: option.id, value: model }, { timeoutMs: 30_000 });
  }

  async #applyMode(mode: RuntimePolicy["mode"]): Promise<void> {
    const modeId = modeFor(this.deps.spec, this.#modes, mode);
    if (!modeId || modeId === this.#modes?.currentModeId) return;
    await this.rpc.request("session/set_mode", { sessionId: this.#sessionId, modeId }, { timeoutMs: 30_000 });
    if (this.#modes) this.#modes = { ...this.#modes, currentModeId: modeId };
  }

  async startTurn(turn: UserTurn): Promise<void> {
    if (this.#turn) throw new Error(`${this.deps.spec.label} is still working on the last message.`);
    if (this.rpc.isClosed) throw new Error(`${this.deps.spec.label} has stopped. Start a new session.`);
    this.#turn = { id: turn.turnId, stream: undefined };
    this.#emit({ type: "turn.started", turnId: turn.turnId });
    this.#emit({ type: "session.updated", status: "running" });
    this.#emit({
      type: "item.updated",
      item: { id: `${turn.turnId}:prompt`, turnId: turn.turnId, kind: "user-message", status: "completed", text: turn.text },
    });
    // The prompt's answer is the end of the turn, so it isn't awaited here.
    this.rpc
      .request<PromptResponse>("session/prompt", { sessionId: this.#sessionId, prompt: [{ type: "text", text: turnInput(turn) }] })
      .then(
        (response) => this.#endTurn(turn.turnId, response.stopReason),
        (error: Error) => this.#failTurn(turn.turnId, error),
      );
  }

  async interrupt(): Promise<void> {
    if (!this.#turn) return;
    // ACP: the client answers every open permission request as cancelled.
    for (const id of [...this.#pending.keys()]) this.#settle(id, undefined);
    this.rpc.notify("session/cancel", { sessionId: this.#sessionId });
  }

  async respond(requestId: string, answer: RequestAnswer): Promise<void> {
    if (!this.#pending.has(requestId)) throw new Error("That request was already answered.");
    this.#settle(requestId, "decision" in answer ? answer.decision : "decline");
  }

  async setPolicy(policy: RuntimePolicy): Promise<void> {
    await this.#applyMode(policy.mode);
  }

  async close(): Promise<void> {
    this.#closing = true;
    for (const id of [...this.#pending.keys()]) this.#settle(id, undefined);
    await this.rpc.close();
  }

  // ---------------------------------------------------------------------------

  #emit(event: AgentEvent): void {
    this.#events.push(event);
  }

  #item(item: TurnItem): void {
    this.#emit({ type: "item.updated", item });
  }

  /** Ends the streamed message or thought, if one is open. */
  #flush(): void {
    const stream = this.#turn?.stream;
    if (!stream || !this.#turn) return;
    this.#turn.stream = undefined;
    this.#item({ id: stream.id, turnId: this.#turn.id, kind: stream.kind, status: "completed", text: stream.text });
  }

  #onUpdate(notification: SessionNotification): void {
    if (this.#replaying || notification.sessionId !== this.#sessionId) return;
    const update: SessionUpdate = notification.update;
    const turn = this.#turn;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        if (!turn) return;
        const kind = update.sessionUpdate === "agent_message_chunk" ? "agent-message" : "reasoning";
        const chunk = textOf(update.content);
        if (!chunk) return;
        if (turn.stream?.kind !== kind) {
          this.#flush();
          turn.stream = { id: randomUUID(), kind, text: "" };
          this.#item({ id: turn.stream.id, turnId: turn.id, kind, status: "in-progress", text: "" });
        }
        turn.stream.text += chunk;
        this.#emit({ type: "output.delta", itemId: turn.stream.id, chunk });
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        if (!turn) return;
        this.#flush();
        this.#onToolCall(turn.id, update);
        return;
      }
      case "plan": {
        if (!turn) return;
        this.#emit({
          type: "plan.updated",
          turnId: turn.id,
          steps: update.entries.map((entry) => ({
            text: entry.content,
            status: entry.status === "in_progress" ? "in-progress" : entry.status === "completed" ? "completed" : "pending",
          })),
        });
        return;
      }
      case "usage_update": {
        if (!turn) return;
        this.#emit({
          type: "usage.updated",
          turnId: turn.id,
          usage: {
            inputTokens: update.used,
            contextWindow: update.size,
            ...(update.cost?.currency === "USD" ? { costUsd: update.cost.amount } : {}),
          },
        });
        return;
      }
      case "current_mode_update": {
        if (this.#modes) this.#modes = { ...this.#modes, currentModeId: update.currentModeId };
        return;
      }
      default:
        return;
    }
  }

  #onToolCall(turnId: string, update: ToolCallUpdate & { sessionUpdate: string }): void {
    const known = this.#tools.get(update.toolCallId);
    const state: ToolState = {
      kind: update.kind ?? known?.kind,
      title: update.title ?? known?.title ?? "",
      name: update.name ?? known?.name,
      status: update.status ? (STATUS[update.status] ?? "in-progress") : (known?.status ?? "in-progress"),
      rawInput: update.rawInput ?? known?.rawInput,
      content: update.content ?? known?.content ?? [],
      locations: update.locations ?? known?.locations ?? [],
    };
    this.#tools.set(update.toolCallId, state);
    this.#item(this.#toolItem(turnId, update.toolCallId, state, update.rawOutput));
  }

  #toolItem(turnId: string, id: string, state: ToolState, rawOutput: unknown): TurnItem {
    const base = { id, turnId, status: state.status } as const;
    const changes = diffsOf(state.content);
    if ((state.kind === "edit" || state.kind === "delete" || state.kind === "move") && (changes.length > 0 || state.kind !== "edit")) {
      const deleted = state.kind === "delete" ? state.locations.map((location) => ({ path: location.path, kind: "delete" as const })) : [];
      return { ...base, kind: "file-change", changes: changes.length > 0 ? changes : deleted };
    }
    if (state.kind === "execute") {
      const output = contentText(state.content) || (typeof rawOutput === "string" ? rawOutput : "");
      const exit = (rawOutput as { exitCode?: unknown; exit_code?: unknown } | undefined) ?? undefined;
      const exitCode = typeof exit?.exitCode === "number" ? exit.exitCode : typeof exit?.exit_code === "number" ? exit.exit_code : undefined;
      return { ...base, kind: "command", command: commandOf(state), output, ...(exitCode === undefined ? {} : { exitCode }) };
    }
    const output = contentText(state.content);
    return {
      ...base,
      kind: "tool-call",
      tool: state.name ?? state.kind ?? "tool",
      title: state.title || (state.name ?? "Tool"),
      input: state.rawInput ?? null,
      ...(output ? { output } : {}),
    };
  }

  async #onRequest(request: IncomingRequest): Promise<unknown> {
    if (request.method !== "session/request_permission") {
      throw new AcpRpcError(request.method, -32601, `Harness doesn't offer ${request.method}.`);
    }
    const params = request.params as RequestPermissionRequest;
    const turn = this.#turn;
    if (!turn) return { outcome: { outcome: "cancelled" } } satisfies RequestPermissionResponse;
    this.#flush();
    const call = params.toolCall;
    const known = this.#tools.get(call.toolCallId);
    const kind = call.kind ?? known?.kind;
    const label = this.deps.spec.label;
    const subject = kind === "execute" ? "command" : kind === "edit" || kind === "delete" || kind === "move" ? "file-change" : "tool";
    const title = call.title ?? known?.title ?? "";
    const paths = (call.locations ?? known?.locations ?? []).map((location) => location.path);
    const decisions = new Set<Decision>(["decline"]);
    for (const option of params.options) {
      if (option.kind === "allow_once") decisions.add("accept");
      if (option.kind === "allow_always") decisions.add("accept-for-session");
    }
    const approval: AgentRequest & { kind: "approval" } = {
      id: randomUUID(),
      kind: "approval",
      turnId: turn.id,
      status: "pending",
      subject,
      title:
        subject === "command"
          ? `${label} wants to run a command`
          : subject === "file-change"
            ? `${label} wants to change files`
            : `${label} wants to use ${title || "a tool"}`,
      itemId: call.toolCallId,
      ...(subject === "command" ? { command: commandOf({ title, rawInput: call.rawInput ?? known?.rawInput }) } : {}),
      ...(paths.length ? { paths } : {}),
      ...(subject === "tool" && title ? { reason: title } : {}),
      options: (["accept", "accept-for-session", "decline"] as const).filter((decision) => decisions.has(decision)),
    };
    return new Promise<RequestPermissionResponse>((resolve) => {
      this.#pending.set(approval.id, { request: approval, options: params.options, resolve });
      this.#emit({ type: "request.updated", request: approval });
      this.#emit({ type: "session.updated", status: "waiting" });
    });
  }

  /** Answers a permission request; undefined cancels it. */
  #settle(requestId: string, decision: Decision | undefined): void {
    const pending = this.#pending.get(requestId);
    if (!pending) return;
    this.#pending.delete(requestId);
    const want = decision === "accept" ? "allow_once" : decision === "accept-for-session" ? "allow_always" : "reject_once";
    const option =
      decision === undefined || decision === "cancel"
        ? undefined
        : (pending.options.find((candidate) => candidate.kind === want) ??
          (decision === "accept-for-session" ? pending.options.find((candidate) => candidate.kind === "allow_once") : undefined) ??
          (want === "reject_once" ? pending.options.find((candidate) => candidate.kind === "reject_always") : undefined));
    pending.resolve(option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } });
    this.#emit({
      type: "request.updated",
      request:
        decision === undefined ? { ...pending.request, status: "cancelled" } : { ...pending.request, status: "resolved", decision },
    });
    if (this.#turn && this.#pending.size === 0) this.#emit({ type: "session.updated", status: "running" });
  }

  #endTurn(turnId: string, stopReason: PromptResponse["stopReason"]): void {
    if (this.#turn?.id !== turnId) return;
    this.#flush();
    const label = this.deps.spec.label;
    const failure: Failure | undefined =
      stopReason === "refusal"
        ? { kind: "provider", message: `${label} declined to continue.` }
        : stopReason === "max_tokens" || stopReason === "max_turn_requests"
          ? { kind: "provider", message: `${label} stopped: it reached its limit for one message.` }
          : undefined;
    this.#finish(turnId, stopReason === "cancelled" ? "interrupted" : failure ? "failed" : "completed", failure);
  }

  #failTurn(turnId: string, error: Error): void {
    if (this.#turn?.id !== turnId) return;
    if (error instanceof AcpClosedError) return; // #onClosed ends the turn.
    this.#flush();
    const label = this.deps.spec.label;
    const failure: Failure =
      error instanceof AcpRpcError && error.code === AUTH_REQUIRED
        ? { kind: "auth", message: `${label} isn't signed in. Sign in from Agents, then send the message again.` }
        : { kind: "provider", message: error.message || `${label} failed.` };
    this.#finish(turnId, "failed", failure);
  }

  #finish(turnId: string, status: "completed" | "interrupted" | "failed", failure: Failure | undefined): void {
    for (const id of [...this.#pending.keys()]) this.#settle(id, undefined);
    // Tools the agent never finished are not running any more.
    for (const [id, state] of this.#tools) {
      if (state.status === "in-progress") {
        state.status = status === "completed" ? "completed" : "failed";
        this.#item(this.#toolItem(turnId, id, state, undefined));
      }
    }
    this.#tools.clear();
    this.#turn = undefined;
    this.#emit({ type: "turn.ended", turnId, status, ...(failure ? { failure } : {}), reusable: true });
    this.#emit({ type: "session.updated", status: "ready" });
  }

  #onClosed(detail: string): void {
    for (const id of [...this.#pending.keys()]) this.#settle(id, undefined);
    if (this.#turn) {
      const turnId = this.#turn.id;
      this.#flush();
      this.#turn = undefined;
      this.#emit({
        type: "turn.ended",
        turnId,
        status: "failed",
        failure: { kind: "process-exit", message: this.#closing ? "The session was closed." : detail },
        reusable: false,
      });
    }
    this.#emit({
      type: "session.updated",
      status: this.#closing ? "stopped" : "error",
      ...(this.#closing ? {} : { detail: `${this.deps.spec.label} stopped unexpectedly.` }),
    });
    this.#events.end();
  }
}
