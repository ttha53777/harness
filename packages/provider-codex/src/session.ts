import { randomUUID } from "node:crypto";

import { AsyncQueue } from "@harness/agent-host";
import type {
  AgentEvent,
  AgentRequest,
  AgentSession,
  Decision,
  Failure,
  RequestAnswer,
  RuntimePolicy,
  SessionOptions,
  TurnEndStatus,
  TurnItem,
  UserTurn,
} from "@harness/protocol";
import { turnInput } from "@harness/protocol";

import { startAppServer, type AppServer, type AppServerOptions } from "./app-server.ts";
import type { CommandExecutionRequestApprovalParams } from "./generated/v2/CommandExecutionRequestApprovalParams.ts";
import type { FileChangeRequestApprovalParams } from "./generated/v2/FileChangeRequestApprovalParams.ts";
import type { PermissionsRequestApprovalParams } from "./generated/v2/PermissionsRequestApprovalParams.ts";
import type { PermissionsRequestApprovalResponse } from "./generated/v2/PermissionsRequestApprovalResponse.ts";
import type { ThreadItem } from "./generated/v2/ThreadItem.ts";
import type { ThreadResumeResponse } from "./generated/v2/ThreadResumeResponse.ts";
import type { ThreadStartResponse } from "./generated/v2/ThreadStartResponse.ts";
import type { ThreadTokenUsage } from "./generated/v2/ThreadTokenUsage.ts";
import type { ToolRequestUserInputParams } from "./generated/v2/ToolRequestUserInputParams.ts";
import type { ToolRequestUserInputResponse } from "./generated/v2/ToolRequestUserInputResponse.ts";
import type { Turn } from "./generated/v2/Turn.ts";
import type { TurnError } from "./generated/v2/TurnError.ts";
import type { TurnPlanStep } from "./generated/v2/TurnPlanStep.ts";
import type { TurnStartResponse } from "./generated/v2/TurnStartResponse.ts";
import type { UserInput } from "./generated/v2/UserInput.ts";
import { codexPolicy, convertItem, displayCommand, failureFromTurnError, planSteps, type CodexPolicy } from "./items.ts";
import type { Notification, RpcConnection, ServerRequestMessage } from "./rpc.ts";

export interface CodexSessionDeps {
  readonly binaryPath: string;
  readonly env: Record<string, string>;
  /** Replaces `startAppServer`, for tests. */
  readonly startServer?: (options: AppServerOptions) => Promise<AppServer>;
}

interface ActiveTurn {
  readonly id: string;
  codexId: string | undefined;
  readonly codexIdReady: Promise<string>;
  readonly bind: (codexId: string) => void;
  failure: Failure | undefined;
  interrupted: boolean;
}

interface PendingRequest {
  readonly request: AgentRequest;
  readonly codexRequestId: string | number;
  readonly resolve: (answer: RequestAnswer | undefined) => void;
}

const APPROVAL_DECISIONS: ReadonlyArray<Decision> = ["accept", "accept-for-session", "decline", "cancel"];
const CODEX_DECISION = { accept: "accept", "accept-for-session": "acceptForSession", decline: "decline", cancel: "cancel" } as const;

function textInput(text: string): UserInput[] {
  return [{ type: "text", text, text_elements: [] }];
}

/**
 * One Codex thread, driven over the user's own `codex app-server`. Approvals
 * and questions arrive as JSON-RPC requests from Codex; Harness answers them
 * when the user decides.
 */
export class CodexSession implements AgentSession {
  readonly #events = new AsyncQueue<AgentEvent>();
  readonly #items = new Map<string, TurnItem>();
  readonly #pending = new Map<string, PendingRequest>();
  readonly #rpc: RpcConnection;
  #threadId = "";
  #policy: CodexPolicy;
  #turn: ActiveTurn | undefined;
  #closing = false;
  #steerCount = 0;

  private constructor(server: AppServer, policy: CodexPolicy) {
    this.#rpc = server.rpc;
    this.#policy = policy;
    this.#rpc.onNotification((notification) => this.#onNotification(notification));
    this.#rpc.onRequest((request) => this.#onRequest(request));
    void this.#rpc.closed.then((closed) => this.#onClosed(closed.message));
  }

  static async open(options: SessionOptions, deps: CodexSessionDeps): Promise<CodexSession> {
    const policy = codexPolicy(options.policy);
    const server = await (deps.startServer ?? startAppServer)({
      binaryPath: deps.binaryPath,
      env: deps.env,
      cwd: options.cwd,
    });
    const session = new CodexSession(server, policy);
    const common = {
      cwd: options.cwd,
      approvalPolicy: policy.approvalPolicy,
      sandbox: policy.sandbox,
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.instructions === undefined ? {} : { developerInstructions: options.instructions }),
    };
    try {
      const response = options.resume
        ? await server.rpc.request<"thread/resume", ThreadResumeResponse>(
            "thread/resume",
            { threadId: options.resume.nativeId, ...common, excludeTurns: true },
            { timeoutMs: 60_000 },
          )
        : await server.rpc.request<"thread/start", ThreadStartResponse>("thread/start", common, { timeoutMs: 60_000 });
      session.#threadId = response.thread.id;
      session.#events.push({ type: "session.updated", status: "ready", nativeId: response.thread.id, model: response.model });
      return session;
    } catch (error) {
      session.#closing = true;
      await server.rpc.close();
      throw error;
    }
  }

  get nativeId(): string {
    return this.#threadId;
  }

  get events(): AsyncIterable<AgentEvent> {
    return this.#events;
  }

  get diagnostics(): string {
    return this.#rpc.diagnostics;
  }

  async startTurn(turn: UserTurn): Promise<void> {
    if (this.#closing || this.#rpc.isClosed) throw new Error("This Codex session is closed.");
    if (this.#turn) throw new Error("A turn is already running. Steer it or wait for it to end.");
    let bind: (codexId: string) => void = () => {};
    const codexIdReady = new Promise<string>((resolve) => (bind = resolve));
    const active: ActiveTurn = { id: turn.turnId, codexId: undefined, codexIdReady, bind: () => {}, failure: undefined, interrupted: false };
    (active as { bind: (codexId: string) => void }).bind = (codexId: string) => {
      if (active.codexId) return;
      active.codexId = codexId;
      bind(codexId);
    };
    this.#turn = active;
    this.#emit({ type: "turn.started", turnId: turn.turnId });
    this.#emit({ type: "session.updated", status: "running" });
    this.#emit({
      type: "item.updated",
      item: { id: `${turn.turnId}:prompt`, turnId: turn.turnId, kind: "user-message", status: "completed", text: turn.text },
    });
    try {
      const response = await this.#rpc.request<"turn/start", TurnStartResponse>(
        "turn/start",
        { threadId: this.#threadId, input: textInput(turnInput(turn)), approvalPolicy: this.#policy.approvalPolicy },
        { timeoutMs: 60_000 },
      );
      active.bind(response.turn.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.#turn === active) this.#finishTurn("failed", { kind: "provider", message }, true);
      throw error;
    }
  }

  async steer(text: string): Promise<void> {
    const turn = this.#turn;
    if (!turn) throw new Error("No turn is running. Start a new turn instead.");
    const expectedTurnId = await turn.codexIdReady;
    this.#emit({
      type: "item.updated",
      item: { id: `${turn.id}:steer:${++this.#steerCount}`, turnId: turn.id, kind: "user-message", status: "completed", text },
    });
    await this.#rpc.request("turn/steer", { threadId: this.#threadId, input: textInput(text), expectedTurnId });
  }

  async interrupt(): Promise<void> {
    const turn = this.#turn;
    if (!turn) return;
    turn.interrupted = true;
    for (const [id] of this.#pending) this.#settle(id, undefined);
    // Codex ignores a cancel sent before it has registered the turn.
    const codexId = await Promise.race([turn.codexIdReady, this.#rpc.closed.then(() => undefined)]);
    if (codexId === undefined || this.#rpc.isClosed) return;
    await this.#rpc.request("turn/interrupt", { threadId: this.#threadId, turnId: codexId }, { timeoutMs: 15_000 });
  }

  async respond(requestId: string, answer: RequestAnswer): Promise<void> {
    if (!this.#pending.has(requestId)) throw new Error(`No open request ${requestId}.`);
    this.#settle(requestId, answer);
  }

  async setPolicy(policy: RuntimePolicy): Promise<void> {
    // Applies from the next turn; the sandbox stays as the thread started.
    this.#policy = { ...codexPolicy(policy), sandbox: this.#policy.sandbox };
  }

  async close(): Promise<void> {
    this.#closing = true;
    for (const [id] of this.#pending) this.#settle(id, undefined);
    await this.#rpc.close();
  }

  // -------------------------------------------------------------------------

  #emit(event: AgentEvent): void {
    this.#events.push(event);
  }

  #upsert(item: TurnItem): void {
    this.#items.set(item.id, item);
    this.#emit({ type: "item.updated", item });
  }

  /** The Harness turn a Codex turn id belongs to. Binds the first Codex turn seen to the running turn. */
  #turnFor(codexTurnId: string | undefined): ActiveTurn | undefined {
    const turn = this.#turn;
    if (!turn) return undefined;
    if (turn.codexId === undefined && codexTurnId !== undefined) turn.bind(codexTurnId);
    return codexTurnId === undefined || turn.codexId === codexTurnId ? turn : undefined;
  }

  #onNotification(notification: Notification): void {
    const params = (notification.params ?? {}) as Record<string, unknown>;
    if (typeof params.threadId === "string" && this.#threadId !== "" && params.threadId !== this.#threadId) return;
    const turnId = typeof params.turnId === "string" ? params.turnId : undefined;

    switch (notification.method) {
      case "turn/started":
        this.#turnFor((params.turn as Turn).id);
        return;
      case "item/started":
      case "item/completed": {
        const turn = this.#turnFor(turnId);
        if (!turn) return;
        const item = convertItem(
          params.item as ThreadItem,
          turn.id,
          notification.method === "item/started" ? "started" : "completed",
        );
        if (item) this.#upsert(item);
        return;
      }
      case "item/agentMessage/delta":
        return this.#delta(turnId, params, "agent-message");
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        return this.#delta(turnId, params, "reasoning");
      case "item/commandExecution/outputDelta":
        return this.#delta(turnId, params, "command");
      case "turn/plan/updated": {
        const turn = this.#turnFor(turnId);
        if (turn) this.#emit({ type: "plan.updated", turnId: turn.id, steps: planSteps(params.plan as TurnPlanStep[]) });
        return;
      }
      case "thread/tokenUsage/updated": {
        const turn = this.#turnFor(turnId);
        const usage = params.tokenUsage as ThreadTokenUsage;
        if (!turn) return;
        this.#emit({
          type: "usage.updated",
          turnId: turn.id,
          usage: {
            inputTokens: usage.last.inputTokens,
            outputTokens: usage.last.outputTokens,
            cacheReadTokens: usage.last.cachedInputTokens,
            cacheWriteTokens: usage.last.cacheWriteInputTokens,
            ...(usage.modelContextWindow === null ? {} : { contextWindow: usage.modelContextWindow }),
          },
        });
        return;
      }
      case "error": {
        const turn = this.#turnFor(turnId);
        if (turn && params.willRetry !== true) turn.failure = failureFromTurnError(params.error as TurnError);
        return;
      }
      case "serverRequest/resolved": {
        // Codex settled a request itself, for example by timing it out.
        for (const [id, pending] of this.#pending) {
          if (pending.codexRequestId === params.requestId) this.#settle(id, undefined);
        }
        return;
      }
      case "turn/completed": {
        const codexTurn = params.turn as Turn;
        const turn = this.#turnFor(codexTurn.id);
        if (!turn) return;
        const status: TurnEndStatus =
          codexTurn.status === "completed"
            ? "completed"
            : codexTurn.status === "interrupted" || turn.interrupted
              ? "interrupted"
              : "failed";
        this.#finishTurn(status, status === "failed" ? (turn.failure ?? failureFromTurnError(codexTurn.error)) : undefined, true);
        return;
      }
      default:
        return;
    }
  }

  #delta(turnId: string | undefined, params: Record<string, unknown>, kind: "agent-message" | "reasoning" | "command"): void {
    const turn = this.#turnFor(turnId);
    const itemId = params.itemId;
    const chunk = params.delta;
    if (!turn || typeof itemId !== "string" || typeof chunk !== "string" || chunk === "") return;
    if (!this.#items.has(itemId)) {
      const base = { id: itemId, turnId: turn.id, status: "in-progress" } as const;
      this.#upsert(
        kind === "command" ? { ...base, kind, command: "", output: "" } : { ...base, kind, text: "" },
      );
    }
    this.#emit({ type: "output.delta", itemId, chunk });
  }

  #finishTurn(status: TurnEndStatus, failure: Failure | undefined, reusable: boolean): void {
    const turn = this.#turn;
    if (!turn) return;
    for (const [id, pending] of this.#pending) if (pending.request.turnId === turn.id) this.#settle(id, undefined);
    for (const item of this.#items.values()) {
      if (item.turnId !== turn.id || item.status !== "in-progress") continue;
      const done = item.kind === "agent-message" || item.kind === "reasoning" || status === "completed";
      this.#upsert({ ...item, status: done ? "completed" : "failed" } as TurnItem);
    }
    for (const [id, item] of this.#items) if (item.turnId === turn.id) this.#items.delete(id);
    this.#turn = undefined;
    this.#emit({ type: "turn.ended", turnId: turn.id, status, ...(failure ? { failure } : {}), reusable });
    this.#emit({ type: "session.updated", status: "ready" });
  }

  #onClosed(detail: string): void {
    for (const [id] of this.#pending) this.#settle(id, undefined);
    if (this.#turn) {
      this.#finishTurn(
        "failed",
        { kind: "process-exit", message: this.#closing ? "The session was closed." : detail },
        false,
      );
    }
    this.#emit({
      type: "session.updated",
      status: this.#closing ? "stopped" : "error",
      ...(this.#closing ? {} : { detail: "Codex stopped unexpectedly." }),
    });
    this.#events.end();
  }

  #settle(requestId: string, answer: RequestAnswer | undefined): void {
    const pending = this.#pending.get(requestId);
    if (!pending) return;
    this.#pending.delete(requestId);
    pending.resolve(answer);
  }

  /** Puts a request to the user and waits. Undefined means it was cancelled. */
  #ask(request: AgentRequest, codexRequestId: string | number): Promise<RequestAnswer | undefined> {
    return new Promise((resolve) => {
      this.#pending.set(request.id, {
        request,
        codexRequestId,
        resolve: (answer) => {
          this.#emit({
            type: "request.updated",
            request:
              answer === undefined
                ? { ...request, status: "cancelled" }
                : request.kind === "approval"
                  ? { ...request, status: "resolved", decision: "decision" in answer ? answer.decision : "decline" }
                  : { ...request, status: "resolved", ...("answers" in answer ? { answers: answer.answers } : {}) },
          });
          if (this.#turn) this.#emit({ type: "session.updated", status: "running" });
          resolve(answer);
        },
      });
      this.#emit({ type: "request.updated", request });
      this.#emit({ type: "session.updated", status: "waiting" });
    });
  }

  async #onRequest(message: ServerRequestMessage): Promise<unknown> {
    const params = (message.params ?? {}) as Record<string, unknown>;
    const turn = this.#turnFor(typeof params.turnId === "string" ? params.turnId : undefined);

    switch (message.method) {
      case "item/commandExecution/requestApproval": {
        const p = params as unknown as CommandExecutionRequestApprovalParams;
        if (!turn) return { decision: "decline" };
        const answer = await this.#ask(
          {
            id: randomUUID(),
            kind: "approval",
            turnId: turn.id,
            status: "pending",
            subject: "command",
            title: "Codex wants to run a command",
            itemId: p.itemId,
            ...(p.command ? { command: displayCommand(p.command) } : {}),
            ...(p.cwd ? { cwd: p.cwd } : {}),
            ...(p.reason ? { reason: p.reason } : {}),
            options: APPROVAL_DECISIONS,
          },
          message.id,
        );
        return { decision: CODEX_DECISION[decisionOf(answer)] };
      }
      case "item/fileChange/requestApproval": {
        const p = params as unknown as FileChangeRequestApprovalParams;
        if (!turn) return { decision: "decline" };
        const item = this.#items.get(p.itemId);
        const paths = item?.kind === "file-change" ? item.changes.map((change) => change.path) : [];
        const answer = await this.#ask(
          {
            id: randomUUID(),
            kind: "approval",
            turnId: turn.id,
            status: "pending",
            subject: "file-change",
            title: p.grantRoot ? "Codex wants to write outside the workspace" : "Codex wants to change files",
            itemId: p.itemId,
            ...(paths.length > 0 ? { paths } : p.grantRoot ? { paths: [p.grantRoot] } : {}),
            ...(p.reason ? { reason: p.reason } : {}),
            options: APPROVAL_DECISIONS,
          },
          message.id,
        );
        return { decision: CODEX_DECISION[decisionOf(answer)] };
      }
      case "item/permissions/requestApproval": {
        const p = params as unknown as PermissionsRequestApprovalParams;
        const declined: PermissionsRequestApprovalResponse = { permissions: {}, scope: "turn" };
        if (!turn) return declined;
        const answer = await this.#ask(
          {
            id: randomUUID(),
            kind: "approval",
            turnId: turn.id,
            status: "pending",
            subject: "permissions",
            title: "Codex wants more permissions",
            itemId: p.itemId,
            cwd: p.cwd,
            ...(p.reason ? { reason: p.reason } : {}),
            options: APPROVAL_DECISIONS,
          },
          message.id,
        );
        const decision = decisionOf(answer);
        if (decision !== "accept" && decision !== "accept-for-session") return declined;
        return {
          permissions: {
            ...(p.permissions.network ? { network: p.permissions.network } : {}),
            ...(p.permissions.fileSystem ? { fileSystem: p.permissions.fileSystem } : {}),
          },
          scope: decision === "accept-for-session" ? "session" : "turn",
        } satisfies PermissionsRequestApprovalResponse;
      }
      case "item/tool/requestUserInput": {
        const p = params as unknown as ToolRequestUserInputParams;
        if (!turn) return { answers: {} };
        const answer = await this.#ask(
          {
            id: randomUUID(),
            kind: "question",
            turnId: turn.id,
            status: "pending",
            questions: p.questions.map((q) => ({
              id: q.id,
              header: q.header,
              text: q.question,
              options: (q.options ?? []).map((o) => ({ label: o.label, description: o.description })),
            })),
          },
          message.id,
        );
        const given = answer && "answers" in answer ? answer.answers : {};
        return {
          answers: Object.fromEntries(Object.entries(given).map(([id, values]) => [id, { answers: [...values] }])),
        } satisfies ToolRequestUserInputResponse;
      }
      case "mcpServer/elicitation/request":
        // Forms from MCP servers are not shown yet: decline rather than leave Codex waiting.
        this.#emit({ type: "raw", provider: "codex", payload: { declined: message.method } });
        return { action: "decline", content: null, _meta: null };
      default:
        throw new Error(`Harness does not handle ${message.method}.`);
    }
  }
}

function decisionOf(answer: RequestAnswer | undefined): Decision {
  if (answer === undefined) return "cancel";
  return "decision" in answer ? answer.decision : "decline";
}
