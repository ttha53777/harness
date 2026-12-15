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

/** Real Codex sessions, recorded with scripts/record-codex.ts, that play shared scenarios. */
const RECORDED: ReadonlyArray<[ScenarioName, string]> = [
  ["approve-command", "command-approval"],
  ["decline-command", "command-declined"],
  ["interrupt", "command-interrupted"],
];

let fakeCodex: string;
let replayCodex: string;

async function launcher(dir: string, name: string, script: string): Promise<string> {
  const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\nexec "${process.execPath}" "${tsxCli}" "${join(import.meta.dirname, script)}"\n`);
  await chmod(path, 0o755);
  return path;
}

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-fake-codex-"));
  fakeCodex = await launcher(dir, "codex", "fake-app-server.ts");
  replayCodex = await launcher(dir, "codex-replay", "replay-app-server.ts");
});

describe("Codex adapter: shared conformance suite on recorded sessions", () => {
  for (const [scenario, fixture] of RECORDED) {
    it(`${scenario} (${fixture})`, async () => {
      const session = await CodexSession.open(
        { sessionId: "s1", cwd: tmpdir(), policy: { mode: "ask", interaction: "default" } },
        {
          binaryPath: replayCodex,
          env: { PATH: process.env.PATH ?? "", REPLAY_FIXTURE: join(import.meta.dirname, "fixtures", `${fixture}.jsonl`) },
        },
      );
      const run = await runScenario(scenario, session);
      expect(run.problems).toEqual([]);
    });
  }
});

describe("Codex adapter: shared conformance suite on scripted sessions", () => {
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
