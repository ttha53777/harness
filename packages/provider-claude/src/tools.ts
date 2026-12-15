import { isAbsolute, relative } from "node:path";

import type { PlanStep, TurnItem } from "@harness/protocol";

/** Longest tool output kept in a saved item. Live output is not limited. */
export const MAX_SAVED_OUTPUT = 64 * 1024;

export function truncateOutput(text: string, limit = MAX_SAVED_OUTPUT): string {
  if (text.length <= limit) return text;
  const head = text.slice(0, Math.floor(limit / 4));
  const tail = text.slice(-Math.floor((limit * 3) / 4));
  return `${head}\n… ${text.length - head.length - tail.length} characters omitted …\n${tail}`;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function displayPath(path: string, cwd: string | undefined): string {
  if (cwd === undefined || !isAbsolute(path)) return path;
  const rel = relative(cwd, path);
  return rel === "" ? "." : rel.startsWith("..") ? path : rel;
}

/** Splits `mcp__server__tool` into its parts. */
export function parseMcpToolName(name: string): { server: string; tool: string } | undefined {
  const match = name.match(/^mcp__(.+?)__(.+)$/);
  return match ? { server: match[1] as string, tool: match[2] as string } : undefined;
}

export interface ToolUse {
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
}

interface ItemContext {
  readonly turnId: string;
  readonly cwd?: string;
  readonly parentId?: string;
}

/** Tools whose calls become a plan update rather than a transcript item. */
export const PLAN_TOOLS = new Set(["TodoWrite", "TaskCreate", "TaskUpdate"]);

/**
 * Tools that are the agent's own bookkeeping: loading deferred tools and
 * reading its task list. They show nothing worth a line in the transcript.
 */
export const HIDDEN_TOOLS = new Set(["ToolSearch", "TaskList", "TaskGet"]);

interface Task {
  subject: string;
  status: PlanStep["status"];
}

/**
 * The agent's task list, rebuilt from its TaskCreate and TaskUpdate calls
 * (Claude Code's newer form of TodoWrite). Ids come from TaskCreate's result;
 * a create is held by its tool_use id until that result names its id.
 */
export class TaskList {
  readonly #tasks = new Map<string, Task>();
  readonly #pending = new Map<string, Task>();
  #created = 0;

  /** Applies a plan tool call. Returns the steps to show, or undefined if nothing visible changed. */
  apply(use: ToolUse): PlanStep[] | undefined {
    const input = use.input;
    if (use.name === "TodoWrite") return planFromTodos(input);
    if (use.name === "TaskCreate") {
      const subject = str(input.subject) ?? str(input.description);
      if (!subject) return undefined;
      this.#pending.set(use.id, { subject, status: "pending" });
      return this.steps();
    }
    if (use.name === "TaskUpdate") {
      const id = str(input.taskId);
      const task = id === undefined ? undefined : this.#tasks.get(id);
      if (!id || !task) return undefined;
      if (input.status === "deleted") this.#tasks.delete(id);
      else {
        if (input.status === "completed") task.status = "completed";
        else if (input.status === "in_progress") task.status = "in-progress";
        else if (input.status === "pending") task.status = "pending";
        task.subject = str(input.subject) ?? task.subject;
      }
      return this.steps();
    }
    return undefined;
  }

  /** Settles a TaskCreate once its result names the new task's id. */
  created(toolUseId: string, result: unknown, text: string): void {
    const task = this.#pending.get(toolUseId);
    if (!task) return;
    this.#pending.delete(toolUseId);
    this.#created++;
    const structured =
      typeof result === "object" && result !== null && "task" in result ? (result as { task?: { id?: unknown } }).task?.id : undefined;
    const id = typeof structured === "string" ? structured : (text.match(/#(\d+)/)?.[1] ?? String(this.#created));
    this.#tasks.set(id, task);
  }

  steps(): PlanStep[] {
    return [...this.#tasks.values(), ...this.#pending.values()].map((task) => ({ text: task.subject, status: task.status }));
  }
}

/** Builds the in-progress item for a tool call. */
export function itemForToolUse(use: ToolUse, context: ItemContext): TurnItem {
  const base = {
    id: use.id,
    turnId: context.turnId,
    status: "in-progress" as const,
    ...(context.parentId === undefined ? {} : { parentId: context.parentId }),
  };
  const input = use.input;
  const path = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);

  switch (use.name) {
    case "Bash":
      return { ...base, kind: "command", command: str(input.command) ?? "", output: "" };
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return { ...base, kind: "file-change", changes: path ? [{ path, kind: "modify" }] : [] };
    case "Write":
      // Write may create or overwrite; the worktree diff is the source of truth.
      return { ...base, kind: "file-change", changes: path ? [{ path, kind: "modify" }] : [] };
    case "WebSearch":
      return { ...base, kind: "web-search", query: str(input.query) ?? "" };
    case "Task":
    case "Agent":
      return {
        ...base,
        kind: "subagent",
        description: str(input.description) ?? str(input.prompt)?.slice(0, 200) ?? "Subagent",
      };
    default:
      break;
  }

  const mcp = parseMcpToolName(use.name);
  if (mcp) {
    return { ...base, kind: "tool-call", tool: mcp.tool, server: mcp.server, title: `${mcp.server}: ${mcp.tool}`, input };
  }
  return { ...base, kind: "tool-call", tool: use.name, title: toolTitle(use.name, input, context.cwd), input };
}

function toolTitle(name: string, input: Record<string, unknown>, cwd: string | undefined): string {
  const path = str(input.file_path) ?? str(input.path);
  switch (name) {
    case "Read":
      return path ? `Read ${displayPath(path, cwd)}` : "Read a file";
    case "Glob":
      return `Find ${str(input.pattern) ?? "files"}`;
    case "Grep":
      return `Search for ${str(input.pattern) ?? "text"}`;
    case "WebFetch":
      return `Fetch ${str(input.url) ?? "a page"}`;
    case "LS":
      return path ? `List ${displayPath(path, cwd)}` : "List files";
    default:
      return name;
  }
}

/** Completes a tool item with its result. */
export function completeToolItem(
  item: TurnItem,
  result: { readonly text: string; readonly isError: boolean; readonly declined: boolean },
): TurnItem {
  const status = result.declined ? "declined" : result.isError ? "failed" : "completed";
  switch (item.kind) {
    case "command":
      return { ...item, status, output: truncateOutput(result.text) };
    case "tool-call":
      return { ...item, status, output: truncateOutput(result.text, 16 * 1024) };
    case "subagent":
      return { ...item, status, result: truncateOutput(result.text, 16 * 1024) };
    default:
      return { ...item, status } as TurnItem;
  }
}

/** Reads a TodoWrite call into plan steps. */
export function planFromTodos(input: Record<string, unknown>): PlanStep[] {
  const todos = Array.isArray(input.todos) ? input.todos : [];
  return todos.flatMap((todo): PlanStep[] => {
    if (typeof todo !== "object" || todo === null) return [];
    const record = todo as Record<string, unknown>;
    const text = str(record.content) ?? str(record.activeForm);
    if (!text) return [];
    const status =
      record.status === "completed" ? "completed" : record.status === "in_progress" ? "in-progress" : "pending";
    return [{ text, status }];
  });
}

/** Flattens a tool_result's content (string or blocks) to text. */
export function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block !== "object" || block === null) return "";
      const record = block as Record<string, unknown>;
      if (record.type === "text" && typeof record.text === "string") return record.text;
      if (record.type === "image") return "[image]";
      return "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
}
