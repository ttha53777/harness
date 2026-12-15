import type { AgentEvent, Failure, FailureKind, TurnEndStatus, TurnItem, Usage } from "@harness/protocol";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

import { completeToolItem, HIDDEN_TOOLS, itemForToolUse, PLAN_TOOLS, TaskList, toolResultText } from "./tools.ts";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null;
}

const ASSISTANT_ERROR_KINDS: Readonly<Record<string, FailureKind>> = {
  rate_limit: "usage-limit",
  billing_error: "usage-limit",
  authentication_failed: "auth",
  oauth_org_not_allowed: "auth",
  account_on_hold: "auth",
  verification_required: "auth",
  cloud_credential_error: "auth",
  overloaded: "provider",
  server_error: "provider",
  model_not_found: "provider",
  invalid_request: "provider",
  max_output_tokens: "provider",
};

/**
 * Turns the Claude Agent SDK's message stream into Harness events for one
 * session. Stateful: it pairs streamed text with the complete blocks that
 * follow, and tool calls with their results.
 *
 * Ids: a text or thinking block is `<message id>:<kind>:<n>`, where n counts
 * blocks of that kind in the message. Streamed partials and the complete
 * message arrive in the same order, so both get the same id. Tool calls use
 * the tool_use id.
 */
export class ClaudeEventMapper {
  #turnId: string | undefined;
  #interrupted = false;
  #messageId: string | undefined;
  /** Stream block index -> item id, for the message being streamed. */
  readonly #streamBlocks = new Map<number, string>();
  /** Per message id: how many blocks of each kind were seen (stream and complete). */
  readonly #streamCounts = new Map<string, Map<string, number>>();
  readonly #completeCounts = new Map<string, Map<string, number>>();
  readonly #items = new Map<string, TurnItem>();
  readonly #text = new Map<string, string>();
  readonly #skippedTools = new Set<string>();
  readonly #declinedTools = new Set<string>();
  readonly #tasks = new TaskList();
  #lastError: Failure | undefined;
  #rateLimitResetsAt: number | undefined;

  constructor(private readonly cwd?: string) {}

  get turnId(): string | undefined {
    return this.#turnId;
  }

  beginTurn(turnId: string): void {
    this.#turnId = turnId;
    this.#interrupted = false;
    this.#lastError = undefined;
  }

  markInterrupted(): void {
    this.#interrupted = true;
  }

  /** The user declined this tool call, so its error result is a decline, not a failure. */
  markDeclined(toolUseId: string): void {
    this.#declinedTools.add(toolUseId);
  }

  map(message: SDKMessage): AgentEvent[] {
    switch (message.type) {
      case "system":
        if (message.subtype === "init") {
          return [{ type: "session.updated", status: this.#turnId ? "running" : "ready", nativeId: message.session_id, model: message.model }];
        }
        return [];
      case "stream_event":
        return this.#turnId ? this.#mapStream(message.event as unknown as Json, message.parent_tool_use_id) : [];
      case "assistant":
        return this.#turnId ? this.#mapAssistant(message) : [];
      case "user":
        return this.#turnId ? this.#mapToolResults(message.message as unknown as Json, message.tool_use_result) : [];
      case "rate_limit_event": {
        const info = message.rate_limit_info;
        if (info.status === "rejected" && typeof info.resetsAt === "number") {
          this.#rateLimitResetsAt = info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt;
        }
        return [];
      }
      case "result":
        return this.#turnId ? this.#mapResult(message as unknown as Json) : [];
      default:
        return [];
    }
  }

  /** Ends the open turn because the agent process went away. */
  endForProcessExit(message: string): AgentEvent[] {
    if (!this.#turnId) return [];
    return this.#endTurn("failed", { kind: "process-exit", message }, false);
  }

  #nextId(counts: Map<string, Map<string, number>>, messageId: string, kind: string): string {
    let perMessage = counts.get(messageId);
    if (!perMessage) counts.set(messageId, (perMessage = new Map()));
    const n = perMessage.get(kind) ?? 0;
    perMessage.set(kind, n + 1);
    return `${messageId}:${kind}:${n}`;
  }

  #upsert(item: TurnItem): AgentEvent {
    this.#items.set(item.id, item);
    return { type: "item.updated", item };
  }

  #parent(parentToolUseId: string | null): { parentId?: string } {
    return parentToolUseId ? { parentId: parentToolUseId } : {};
  }

  #mapStream(event: Json, parentToolUseId: string | null): AgentEvent[] {
    const turnId = this.#turnId as string;
    switch (event.type) {
      case "message_start": {
        const message = isRecord(event.message) ? event.message : {};
        this.#messageId = typeof message.id === "string" ? message.id : undefined;
        this.#streamBlocks.clear();
        return [];
      }
      case "content_block_start": {
        const block = isRecord(event.content_block) ? event.content_block : {};
        const index = typeof event.index === "number" ? event.index : -1;
        if (!this.#messageId || (block.type !== "text" && block.type !== "thinking")) return [];
        const kind = block.type === "text" ? "agent-message" : "reasoning";
        const id = this.#nextId(this.#streamCounts, this.#messageId, block.type);
        this.#streamBlocks.set(index, id);
        this.#text.set(id, "");
        return [this.#upsert({ id, turnId, kind, status: "in-progress", text: "", ...this.#parent(parentToolUseId) })];
      }
      case "content_block_delta": {
        const index = typeof event.index === "number" ? event.index : -1;
        const id = this.#streamBlocks.get(index);
        const delta = isRecord(event.delta) ? event.delta : {};
        const chunk =
          delta.type === "text_delta" && typeof delta.text === "string"
            ? delta.text
            : delta.type === "thinking_delta" && typeof delta.thinking === "string"
              ? delta.thinking
              : undefined;
        if (!id || chunk === undefined || chunk === "") return [];
        this.#text.set(id, (this.#text.get(id) ?? "") + chunk);
        return [{ type: "output.delta", itemId: id, chunk }];
      }
      default:
        return [];
    }
  }

  #mapAssistant(message: Extract<SDKMessage, { type: "assistant" }>): AgentEvent[] {
    const turnId = this.#turnId as string;
    const events: AgentEvent[] = [];
    const body = message.message as unknown as Json;
    const messageId = typeof body.id === "string" ? body.id : message.uuid;
    const parent = this.#parent(message.parent_tool_use_id);

    if (message.error) {
      const text = Array.isArray(body.content) ? toolResultText(body.content) : "";
      this.#lastError = {
        kind: ASSISTANT_ERROR_KINDS[message.error] ?? "unknown",
        message: text || message.error.replace(/_/g, " "),
        ...(this.#rateLimitResetsAt === undefined ? {} : { resetsAt: this.#rateLimitResetsAt }),
      };
      return events;
    }

    for (const block of Array.isArray(body.content) ? body.content : []) {
      if (!isRecord(block)) continue;
      if (block.type === "text" || block.type === "thinking") {
        const id = this.#nextId(this.#completeCounts, messageId, block.type);
        const text = block.type === "text" ? String(block.text ?? "") : String(block.thinking ?? "");
        if (text === "" && !this.#items.has(id)) continue;
        const kind = block.type === "text" ? "agent-message" : "reasoning";
        this.#text.delete(id);
        events.push(this.#upsert({ id, turnId, kind, status: "completed", text, ...parent }));
      } else if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        const input = isRecord(block.input) ? block.input : {};
        if (PLAN_TOOLS.has(block.name)) {
          this.#skippedTools.add(block.id);
          const steps = this.#tasks.apply({ id: block.id, name: block.name, input });
          if (steps) events.push({ type: "plan.updated", turnId, steps });
          continue;
        }
        if (HIDDEN_TOOLS.has(block.name)) {
          this.#skippedTools.add(block.id);
          continue;
        }
        events.push(
          this.#upsert(
            itemForToolUse(
              { id: block.id, name: block.name, input },
              { turnId, ...(this.cwd === undefined ? {} : { cwd: this.cwd }), ...parent },
            ),
          ),
        );
      }
    }
    return events;
  }

  #mapToolResults(body: Json, structured: unknown): AgentEvent[] {
    const events: AgentEvent[] = [];
    if (!Array.isArray(body.content)) return events;
    for (const block of body.content) {
      if (!isRecord(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
      const id = block.tool_use_id;
      if (this.#skippedTools.delete(id)) {
        if (block.is_error !== true) this.#tasks.created(id, structured, toolResultText(block.content));
        continue;
      }
      const item = this.#items.get(id);
      if (!item || item.status !== "in-progress") continue;
      events.push(
        this.#upsert(
          completeToolItem(item, {
            text: toolResultText(block.content),
            isError: block.is_error === true,
            declined: this.#declinedTools.delete(id),
          }),
        ),
      );
    }
    return events;
  }

  #mapResult(result: Json): AgentEvent[] {
    const turnId = this.#turnId as string;
    const events: AgentEvent[] = [];
    const usage = isRecord(result.usage) ? result.usage : {};
    const num = (value: unknown) => (typeof value === "number" ? value : undefined);
    const usageEvent: Usage = Object.fromEntries(
      Object.entries({
        inputTokens: num(usage.input_tokens),
        outputTokens: num(usage.output_tokens),
        cacheReadTokens: num(usage.cache_read_input_tokens),
        cacheWriteTokens: num(usage.cache_creation_input_tokens),
        costUsd: num(result.total_cost_usd),
      }).filter(([, value]) => value !== undefined),
    );
    events.push({ type: "usage.updated", turnId, usage: usageEvent });

    const terminal = typeof result.terminal_reason === "string" ? result.terminal_reason : undefined;
    const aborted = terminal === "aborted_streaming" || terminal === "aborted_tools";
    if (this.#interrupted || aborted) {
      events.push(...this.#endTurn("interrupted", undefined, true));
    } else if (result.subtype === "success" && result.is_error !== true) {
      events.push(...this.#endTurn("completed", undefined, true));
    } else {
      const failure: Failure =
        this.#lastError ??
        (terminal === "blocking_limit" || terminal === "five_hour_line_reached"
          ? {
              kind: "usage-limit",
              message: "Claude's usage limit was reached.",
              ...(this.#rateLimitResetsAt === undefined ? {} : { resetsAt: this.#rateLimitResetsAt }),
            }
          : {
              kind: "provider",
              message:
                typeof result.result === "string" && result.result
                  ? result.result
                  : `Claude stopped: ${String(result.subtype ?? terminal ?? "unknown error").replace(/_/g, " ")}.`,
            });
      events.push(...this.#endTurn("failed", failure, true));
    }
    return events;
  }

  #endTurn(status: TurnEndStatus, failure: Failure | undefined, reusable: boolean): AgentEvent[] {
    const turnId = this.#turnId as string;
    const events: AgentEvent[] = [];
    for (const item of this.#items.values()) {
      if (item.turnId !== turnId || item.status !== "in-progress") continue;
      if (item.kind === "agent-message" || item.kind === "reasoning") {
        events.push(this.#upsert({ ...item, status: "completed", text: this.#text.get(item.id) ?? item.text }));
      } else {
        events.push(this.#upsert({ ...item, status: status === "completed" ? "completed" : "failed" } as TurnItem));
      }
    }
    for (const [id, item] of this.#items) if (item.turnId === turnId) this.#items.delete(id);
    this.#text.clear();
    this.#streamBlocks.clear();
    this.#streamCounts.clear();
    this.#completeCounts.clear();
    this.#turnId = undefined;
    this.#rateLimitResetsAt = undefined;
    events.push({ type: "turn.ended", turnId, status, ...(failure ? { failure } : {}), reusable });
    return events;
  }
}
