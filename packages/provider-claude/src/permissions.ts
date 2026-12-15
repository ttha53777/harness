import type { AgentRequest, Decision, Question, RequestAnswer, RuntimePolicy } from "@harness/protocol";
import type { CanUseTool, PermissionMode, PermissionResult, PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";

import { parseMcpToolName } from "./tools.ts";

export interface ClaudeModeSettings {
  readonly permissionMode: PermissionMode;
  readonly allowDangerouslySkipPermissions?: true;
}

/** Maps Harness's policy onto Claude Code's own permission modes. */
export function claudeMode(policy: RuntimePolicy): ClaudeModeSettings {
  if (policy.interaction === "plan") return { permissionMode: "plan" };
  switch (policy.mode) {
    case "ask":
      return { permissionMode: "default" };
    case "auto-edit":
      return { permissionMode: "acceptEdits" };
    case "full-auto":
      return { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true };
  }
}

type CanUseToolOptions = Parameters<CanUseTool>[2];

const FILE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/** Describes a `canUseTool` call as a Harness approval request. */
export function approvalRequest(input: {
  readonly id: string;
  readonly turnId: string;
  readonly toolName: string;
  readonly toolInput: Record<string, unknown>;
  readonly options: CanUseToolOptions;
}): Extract<AgentRequest, { kind: "approval" }> {
  const { toolName, toolInput, options } = input;
  const path = [toolInput.file_path, toolInput.notebook_path].find((value) => typeof value === "string") as
    | string
    | undefined;
  const subject = toolName === "Bash" ? "command" : FILE_TOOLS.has(toolName) ? "file-change" : "tool";
  const mcp = parseMcpToolName(toolName);
  const fallbackTitle =
    subject === "command"
      ? "Claude wants to run a command"
      : subject === "file-change"
        ? "Claude wants to change a file"
        : `Claude wants to use ${mcp ? `${mcp.server}: ${mcp.tool}` : toolName}`;
  const allowStanding = options.suppressAlwaysAllowRule !== true;
  const decisions: Decision[] = allowStanding
    ? ["accept", "accept-for-session", "decline", "cancel"]
    : ["accept", "decline", "cancel"];
  const reason = options.decisionReason?.replace(/\u001b\[[0-9;]*m/g, "").trim();
  return {
    id: input.id,
    kind: "approval",
    turnId: input.turnId,
    status: "pending",
    subject,
    title: options.title ?? fallbackTitle,
    itemId: options.toolUseID,
    ...(subject === "command" && typeof toolInput.command === "string" ? { command: toolInput.command } : {}),
    ...(path ? { paths: [path] } : options.blockedPath ? { paths: [options.blockedPath] } : {}),
    ...(reason ? { reason } : {}),
    options: decisions,
  };
}

/** Turns the user's decision into the SDK's permission result. */
export function permissionResult(input: {
  readonly toolName: string;
  readonly toolInput: Record<string, unknown>;
  readonly toolUseID: string;
  readonly answer: RequestAnswer;
  readonly suggestions?: ReadonlyArray<PermissionUpdate>;
}): PermissionResult {
  if (!("decision" in input.answer)) {
    return { behavior: "deny", message: "The user did not answer this request.", toolUseID: input.toolUseID };
  }
  const { decision, note } = input.answer;
  if (decision === "accept" || decision === "accept-for-session") {
    return {
      behavior: "allow",
      updatedInput: input.toolInput,
      toolUseID: input.toolUseID,
      ...(decision === "accept-for-session"
        ? { updatedPermissions: sessionPermissionUpdates(input.toolName, input.suggestions) }
        : {}),
    };
  }
  const trimmed = note?.trim();
  return {
    behavior: "deny",
    message: trimmed
      ? `The user declined this tool call and said:\n${trimmed}`
      : decision === "cancel"
        ? "The user cancelled this tool call."
        : "The user declined this tool call.",
    toolUseID: input.toolUseID,
    ...(decision === "cancel" ? { interrupt: true } : {}),
  };
}

/** "Allow for this session" keeps the grant in the session only, never in the user's settings files. */
function sessionPermissionUpdates(
  toolName: string,
  suggestions: ReadonlyArray<PermissionUpdate> | undefined,
): PermissionUpdate[] {
  const updates = (suggestions ?? [])
    .filter((suggestion) => suggestion.type !== "setMode")
    .map((suggestion) => ({ ...suggestion, destination: "session" as const }));
  if (updates.length > 0) return updates;
  return [{ type: "addRules", rules: [{ toolName }], behavior: "allow", destination: "session" }];
}

// ---------------------------------------------------------------------------
// AskUserQuestion: Claude asks the user multiple-choice questions through canUseTool.

export const ASK_USER_QUESTION = "AskUserQuestion";

export function questionRequest(input: {
  readonly id: string;
  readonly turnId: string;
  readonly toolInput: Record<string, unknown>;
  readonly itemId?: string;
}): Extract<AgentRequest, { kind: "question" }> {
  const raw = Array.isArray(input.toolInput.questions) ? input.toolInput.questions : [];
  const questions: Question[] = raw.flatMap((entry, index): Question[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const q = entry as Record<string, unknown>;
    if (typeof q.question !== "string") return [];
    const options = Array.isArray(q.options) ? q.options : [];
    return [
      {
        id: String(index),
        text: q.question,
        ...(typeof q.header === "string" ? { header: q.header } : {}),
        multiSelect: q.multiSelect === true,
        options: options.flatMap((option) =>
          typeof option === "object" && option !== null && typeof (option as Record<string, unknown>).label === "string"
            ? [
                {
                  label: (option as Record<string, string>).label as string,
                  ...(typeof (option as Record<string, unknown>).description === "string"
                    ? { description: (option as Record<string, string>).description as string }
                    : {}),
                },
              ]
            : [],
        ),
      },
    ];
  });
  return {
    id: input.id,
    kind: "question",
    turnId: input.turnId,
    status: "pending",
    ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
    questions,
  };
}

/** Claude reads answers keyed by question text; multi-select answers are comma-separated. */
export function questionResult(input: {
  readonly request: Extract<AgentRequest, { kind: "question" }>;
  readonly toolInput: Record<string, unknown>;
  readonly toolUseID: string;
  readonly answer: RequestAnswer;
}): PermissionResult {
  if (!("answers" in input.answer)) {
    const declined = input.answer.decision === "decline" || input.answer.decision === "cancel";
    if (declined) {
      return {
        behavior: "deny",
        message: input.answer.note?.trim() || "The user dismissed the questions.",
        toolUseID: input.toolUseID,
      };
    }
  }
  const given = "answers" in input.answer ? input.answer.answers : {};
  const answers: Record<string, string> = {};
  for (const question of input.request.questions) {
    const picked = given[question.id] ?? [];
    answers[question.text] = picked.length > 0 ? picked.join(", ") : "[No preference]";
  }
  return { behavior: "allow", updatedInput: { ...input.toolInput, answers }, toolUseID: input.toolUseID };
}
