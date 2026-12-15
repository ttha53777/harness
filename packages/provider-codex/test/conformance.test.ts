import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runScenario, SCENARIOS, type ScenarioName } from "@harness/agent-host";
import { beforeAll, describe, expect, it } from "vitest";

import { CodexSession } from "../src/index.ts";

/** The scripted app-server scenario that plays each shared scenario. */
const FAKE_SCENARIO: Record<ScenarioName, string> = {
  "approve-command": "approval",
  "decline-command": "approval",
  question: "question",
  interrupt: "interrupt",
  "process-exit": "crash",
};

let fakeCodex: string;

beforeAll(async () => {
  const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
  const dir = await mkdtemp(join(tmpdir(), "harness-fake-codex-"));
  fakeCodex = join(dir, "codex");
  await writeFile(fakeCodex, `#!/bin/sh\nexec "${process.execPath}" "${tsxCli}" "${join(import.meta.dirname, "fake-app-server.ts")}"\n`);
  await chmod(fakeCodex, 0o755);
});

describe("Codex adapter: shared conformance suite", () => {
  for (const scenario of Object.keys(SCENARIOS) as ScenarioName[]) {
    it(scenario, async () => {
      const session = await CodexSession.open(
        { sessionId: "s1", cwd: tmpdir(), policy: { mode: "ask", interaction: "default" } },
        { binaryPath: fakeCodex, env: { PATH: process.env.PATH ?? "", FAKE_SCENARIO: FAKE_SCENARIO[scenario] } },
      );
      const run = await runScenario(scenario, session);
      expect(run.problems).toEqual([]);
    });
  }
});
