import type { CanUseTool, Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

import { ClaudeSession, type ClaudeSessionDeps } from "../src/index.ts";

/**
 * A scripted stand-in for the SDK's `query`. Each test drives it: the script
 * receives the options (for canUseTool) and the prompts, and yields messages.
 */
export type Script = (ctx: {
  options: Options;
  nextPrompt: () => Promise<SDKUserMessage | undefined>;
  interrupted: () => boolean;
}) => AsyncGenerator<SDKMessage>;

export function fakeQuery(script: Script): NonNullable<ClaudeSessionDeps["query"]> {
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

export const SESSION = "11111111-1111-4111-8111-111111111111";
export const init = { type: "system", subtype: "init", session_id: SESSION, model: "claude-test", cwd: "/w" } as unknown as SDKMessage;
export const toolUse = (id: string, command: string) =>
  ({
    type: "assistant",
    parent_tool_use_id: null,
    uuid: `a-${id}`,
    session_id: SESSION,
    message: { id: `msg-${id}`, content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
  }) as unknown as SDKMessage;
export const toolResult = (id: string, text: string, isError = false) =>
  ({
    type: "user",
    parent_tool_use_id: null,
    session_id: SESSION,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }] },
  }) as unknown as SDKMessage;
export const say = (id: string, text: string) =>
  ({
    type: "assistant",
    parent_tool_use_id: null,
    uuid: `a-${id}`,
    session_id: SESSION,
    message: { id, content: [{ type: "text", text }] },
  }) as unknown as SDKMessage;
export const result = (subtype = "success", extra: Record<string, unknown> = {}) =>
  ({
    type: "result",
    subtype,
    is_error: subtype !== "success",
    usage: { input_tokens: 10, output_tokens: 5 },
    total_cost_usd: 0.001,
    session_id: SESSION,
    ...extra,
  }) as unknown as SDKMessage;

export async function askTool(options: Options, toolName: string, input: Record<string, unknown>, toolUseID: string) {
  const controller = new AbortController();
  return (options.canUseTool as CanUseTool)(toolName, input, {
    signal: controller.signal,
    toolUseID,
    requestId: `req-${toolUseID}`,
    title: "Claude wants to run rm -rf build",
    suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "rm:*" }], behavior: "allow", destination: "localSettings" }],
  });
}

export function open(script: Script): ClaudeSession {
  return new ClaudeSession(
    { sessionId: "s1", cwd: "/w", policy: { mode: "ask", interaction: "default" } },
    { binaryPath: "/usr/bin/false", env: {}, query: fakeQuery(script) },
  );
}

