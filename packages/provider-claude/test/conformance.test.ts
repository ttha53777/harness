import { readFileSync } from "node:fs";
import { join } from "node:path";

import { runScenario, SCENARIOS, type ScenarioName } from "@harness/agent-host";
import type { CanUseTool, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";

import type { ClaudeSession } from "../src/index.ts";
import { askTool, init, open, result, say, toolResult, toolUse, type Script } from "./fake-query.ts";

/** Claude Code's side of each shared scenario, as the SDK would stream it. */
const SCRIPTS: Record<ScenarioName, Script> = {
  "approve-command": async function* ({ options, nextPrompt }) {
    await nextPrompt();
    yield init;
    yield toolUse("tu1", "rm -rf build");
    const permission = await askTool(options, "Bash", { command: "rm -rf build" }, "tu1");
    if (permission?.behavior !== "allow") throw new Error("expected the command to be allowed");
    yield toolResult("tu1", "removed build");
    yield say("m2", "Done.");
    yield result();
    await nextPrompt();
  },
  "decline-command": async function* ({ options, nextPrompt }) {
    await nextPrompt();
    yield init;
    yield toolUse("tu1", "rm -rf build");
    const permission = await askTool(options, "Bash", { command: "rm -rf build" }, "tu1");
    if (permission?.behavior !== "deny") throw new Error("expected the command to be denied");
    yield toolResult("tu1", permission.message, true);
    yield say("m2", "Understood.");
    yield result();
    await nextPrompt();
  },
  question: async function* ({ options, nextPrompt }) {
    await nextPrompt();
    yield init;
    const questions = [
      { question: "Which database?", header: "Database", multiSelect: false, options: [{ label: "SQLite", description: "Local" }, { label: "Postgres", description: "Server" }] },
    ];
    await (options.canUseTool as CanUseTool)("AskUserQuestion", { questions }, {
      signal: new AbortController().signal,
      toolUseID: "tu-q",
      requestId: "req-q",
    });
    yield say("m2", "Using SQLite.");
    yield result();
    await nextPrompt();
  },
  interrupt: async function* ({ nextPrompt, interrupted }) {
    await nextPrompt();
    yield init;
    yield toolUse("tu1", "sleep 100");
    while (!interrupted()) await new Promise((resolve) => setTimeout(resolve, 5));
    yield result("error_during_execution", { terminal_reason: "aborted_tools" });
    await nextPrompt();
  },
  "process-exit": async function* ({ nextPrompt }) {
    await nextPrompt();
    yield init;
    yield toolUse("tu1", "make");
    throw new Error("Claude Code process exited with code 1");
  },
};

/**
 * Replays a real recorded session (scripts/record-claude.ts): SDK messages in
 * order, with the recorded permission prompts put to the session at the same
 * points and the recorded Stop awaited where the user pressed it.
 */
function recorded(name: string): Script {
  const [, ...lines] = readFileSync(join(import.meta.dirname, "fixtures", `${name}.jsonl`), "utf8").trim().split("\n");
  const frames = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return async function* ({ options, nextPrompt, interrupted }) {
    await nextPrompt();
    for (const frame of frames) {
      if (frame.harness === "permission") {
        await askTool(options, frame.toolName as string, frame.input as Record<string, unknown>, frame.toolUseID as string);
      } else if (frame.harness === "interrupt") {
        while (!interrupted()) await new Promise((resolve) => setTimeout(resolve, 5));
      } else {
        yield frame as unknown as SDKMessage;
      }
    }
    await nextPrompt();
  };
}

const RECORDED: ReadonlyArray<[ScenarioName, string]> = [
  ["approve-command", "write-approval"],
  ["decline-command", "write-declined"],
  ["interrupt", "command-interrupted"],
];

describe("Claude Code adapter: shared conformance suite on recorded sessions", () => {
  for (const [scenario, fixture] of RECORDED) {
    it(`${scenario} (${fixture})`, async () => {
      const run = await runScenario(scenario, open(recorded(fixture)));
      expect(run.problems).toEqual([]);
    });
  }
});

describe("Claude Code adapter: shared conformance suite on scripted sessions", () => {
  for (const scenario of Object.keys(SCENARIOS) as ScenarioName[]) {
    it(scenario, async () => {
      const session: ClaudeSession = open(SCRIPTS[scenario]);
      const run = await runScenario(scenario, session);
      expect(run.problems).toEqual([]);
    });
  }
});
