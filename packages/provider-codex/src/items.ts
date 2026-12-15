import type { Failure, FailureKind, FileChange, ItemStatus, PlanStep, RuntimePolicy, TurnItem } from "@harness/protocol";

import type { AskForApproval } from "./generated/v2/AskForApproval.ts";
import type { CodexErrorInfo } from "./generated/v2/CodexErrorInfo.ts";
import type { FileUpdateChange } from "./generated/v2/FileUpdateChange.ts";
import type { SandboxMode } from "./generated/v2/SandboxMode.ts";
import type { ThreadItem } from "./generated/v2/ThreadItem.ts";
import type { TurnError } from "./generated/v2/TurnError.ts";
import type { TurnPlanStep } from "./generated/v2/TurnPlanStep.ts";

export const MAX_SAVED_OUTPUT = 64 * 1024;

function truncate(text: string, limit = MAX_SAVED_OUTPUT): string {
  if (text.length <= limit) return text;
  const head = text.slice(0, Math.floor(limit / 4));
  const tail = text.slice(-Math.floor((limit * 3) / 4));
  return `${head}\n… ${text.length - head.length - tail.length} characters omitted …\n${tail}`;
}

export interface CodexPolicy {
  readonly approvalPolicy: AskForApproval;
  readonly sandbox: SandboxMode;
}

/**
 * Maps Harness's policy onto Codex's approval policy and sandbox. Every mode
 * keeps Codex's workspace sandbox: "full auto" means nothing asks, not that
 * commands may write outside the workspace.
 */
export function codexPolicy(policy: RuntimePolicy): CodexPolicy {
  if (policy.interaction === "plan") {
    throw new Error("Codex has no plan mode in this version of Harness.");
  }
  switch (policy.mode) {
    case "ask":
      return { approvalPolicy: "untrusted", sandbox: "workspace-write" };
    case "auto-edit":
      return { approvalPolicy: "on-request", sandbox: "workspace-write" };
    case "full-auto":
      return { approvalPolicy: "never", sandbox: "workspace-write" };
  }
}

function status(value: string | undefined, phase: "started" | "completed"): ItemStatus {
  switch (value) {
    case "inProgress":
      return phase === "completed" ? "completed" : "in-progress";
    case "completed":
      return "completed";
    case "failed":
    case "interrupted":
      return "failed";
    case "declined":
      return "declined";
    default:
      return phase === "completed" ? "completed" : "in-progress";
  }
}

function fileChange(change: FileUpdateChange): FileChange {
  const kind = change.kind as { type: string; move_path?: string | null };
  if (kind.type === "add") return { path: change.path, kind: "add", diff: change.diff };
  if (kind.type === "delete") return { path: change.path, kind: "delete", diff: change.diff };
  if (kind.move_path) return { path: change.path, kind: "rename", movePath: kind.move_path, diff: change.diff };
  return { path: change.path, kind: "modify", diff: change.diff };
}

function jsonText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) =>
        typeof part === "object" && part !== null && typeof (part as Record<string, unknown>).text === "string"
          ? ((part as Record<string, unknown>).text as string)
          : JSON.stringify(part),
      )
      .join("\n");
  }
  return value === null || value === undefined ? "" : JSON.stringify(value);
}

/**
 * Converts a Codex thread item. Returns undefined for kinds Harness doesn't
 * show (user messages, which Harness records itself, and internal markers).
 * Unknown kinds from newer Codex releases are ignored, not errors.
 */
export function convertItem(item: ThreadItem, turnId: string, phase: "started" | "completed"): TurnItem | undefined {
  const base = { id: item.id, turnId } as const;
  const record = item as unknown as Record<string, unknown>;
  switch (item.type) {
    case "agentMessage":
      return { ...base, kind: "agent-message", status: phase === "completed" ? "completed" : "in-progress", text: item.text };
    case "plan":
      return { ...base, kind: "agent-message", status: phase === "completed" ? "completed" : "in-progress", text: item.text };
    case "reasoning": {
      const text = item.summary.length > 0 ? item.summary.join("\n\n") : item.content.join("\n");
      return { ...base, kind: "reasoning", status: phase === "completed" ? "completed" : "in-progress", text };
    }
    case "commandExecution":
      return {
        ...base,
        kind: "command",
        status: status(item.status, phase),
        command: displayCommand(item.command),
        cwd: item.cwd,
        output: truncate(item.aggregatedOutput ?? ""),
        ...(item.exitCode === null ? {} : { exitCode: item.exitCode }),
      };
    case "fileChange":
      return { ...base, kind: "file-change", status: status(item.status, phase), changes: item.changes.map(fileChange) };
    case "mcpToolCall":
      return {
        ...base,
        kind: "tool-call",
        status: status(item.status, phase),
        tool: item.tool,
        server: item.server,
        title: `${item.server}: ${item.tool}`,
        input: item.arguments,
        ...(item.result
          ? { output: truncate(jsonText(item.result.content), 16 * 1024) }
          : item.error
            ? { output: item.error.message }
            : {}),
      };
    case "dynamicToolCall":
      return {
        ...base,
        kind: "tool-call",
        status: status(item.status, phase),
        tool: item.tool,
        title: item.tool,
        input: item.arguments,
        ...(item.contentItems ? { output: truncate(jsonText(item.contentItems), 16 * 1024) } : {}),
      };
    case "webSearch":
      return {
        ...base,
        kind: "web-search",
        status: phase === "completed" ? "completed" : "in-progress",
        query: typeof record.query === "string" ? record.query : "",
      };
    case "collabAgentToolCall":
      return {
        ...base,
        kind: "subagent",
        status: status(item.status, phase),
        description: item.prompt?.slice(0, 200) ?? "Subagent",
      };
    default:
      return undefined;
  }
}

export function planSteps(plan: ReadonlyArray<TurnPlanStep>): PlanStep[] {
  return plan.map((step) => ({
    text: step.step,
    status: step.status === "completed" ? "completed" : step.status === "inProgress" ? "in-progress" : "pending",
  }));
}

const ERROR_KINDS: ReadonlyArray<[ReadonlyArray<string>, FailureKind]> = [
  [
    [
      "usageLimitExceeded",
      "rateLimitExceeded",
      "sessionBudgetExceeded",
      "apiKeySpendLimitExceeded",
      "projectSpendLimitExceeded",
      "organizationSpendLimitExceeded",
    ],
    "usage-limit",
  ],
  [["unauthorized"], "auth"],
  [["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected"], "network"],
];

function errorInfoName(info: CodexErrorInfo | null): string | undefined {
  if (info === null) return undefined;
  if (typeof info === "string") return info;
  return Object.keys(info)[0];
}

export function failureFromTurnError(error: TurnError | null | undefined): Failure {
  if (!error) return { kind: "provider", message: "Codex stopped without saying why." };
  const name = errorInfoName(error.codexErrorInfo);
  const kind = ERROR_KINDS.find(([names]) => name !== undefined && names.includes(name))?.[1] ?? "provider";
  return { kind, message: error.message };
}

/**
 * Codex runs every command through the user's shell, as `/bin/zsh -lc '…'`.
 * People want to see the command itself, so the wrapper comes off when it is
 * exactly one quoted argument; anything else is shown as it came.
 */
export function displayCommand(command: string): string {
  const match = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|k)?sh -l?c (['"])([\s\S]*)\1$/.exec(command.trim());
  if (!match) return command;
  const [, quote, body = ""] = match;
  if (quote === "'") {
    // Inside single quotes the only way to write a quote is '\'' .
    const rest = body.replace(/'\\''/g, "");
    return rest.includes("'") ? command : body.replace(/'\\''/g, "'");
  }
  if (/(^|[^\\])"/.test(body)) return command;
  return body.replace(/\\(["\\$`])/g, "$1");
}
