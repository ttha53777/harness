import { runScenario, SCENARIOS, type ScenarioName } from "@harness/agent-host";
import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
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

describe("Claude Code adapter: shared conformance suite", () => {
  for (const scenario of Object.keys(SCENARIOS) as ScenarioName[]) {
    it(scenario, async () => {
      const session: ClaudeSession = open(SCRIPTS[scenario]);
      const run = await runScenario(scenario, session);
      expect(run.problems).toEqual([]);
    });
  }
});
