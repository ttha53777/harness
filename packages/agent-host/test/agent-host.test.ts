import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentEvent, AgentSession } from "@harness/protocol";
import { describe, expect, it } from "vitest";

import {
  AsyncQueue,
  agentEnvironment,
  checkEventStream,
  runScenario,
  checkVersion,
  compareVersions,
  findExecutable,
  killGroup,
  mergePaths,
  parseVersion,
  resolveInstall,
  runCommand,
  spawnGroup,
} from "../src/index.ts";

describe("AsyncQueue", () => {
  it("delivers buffered and later items, then ends", async () => {
    const queue = new AsyncQueue<number>();
    queue.push(1);
    setTimeout(() => {
      queue.push(2);
      queue.end();
    }, 5);
    const seen: number[] = [];
    for await (const n of queue) seen.push(n);
    expect(seen).toEqual([1, 2]);
  });

  it("throws after buffered items when failed", async () => {
    const queue = new AsyncQueue<number>();
    queue.push(1);
    queue.fail(new Error("boom"));
    const seen: number[] = [];
    await expect(
      (async () => {
        for await (const n of queue) seen.push(n);
      })(),
    ).rejects.toThrow("boom");
    expect(seen).toEqual([1]);
  });

  it("allows only one consumer", () => {
    const queue = new AsyncQueue<number>();
    queue[Symbol.asyncIterator]();
    expect(() => queue[Symbol.asyncIterator]()).toThrow();
  });
});

describe("agentEnvironment", () => {
  it("strips ambient credentials and host runtime variables", () => {
    const env = agentEnvironment({
      HOME: "/home/u",
      ANTHROPIC_API_KEY: "sk-stray",
      OPENAI_API_KEY: "sk-stray",
      ELECTRON_RUN_AS_NODE: "1",
    });
    expect(env).toEqual({ HOME: "/home/u" });
  });

  it("keeps credentials the instance was configured with", () => {
    const env = agentEnvironment({ ANTHROPIC_API_KEY: "sk-stray" }, { configured: { ANTHROPIC_API_KEY: "sk-set" } });
    expect(env.ANTHROPIC_API_KEY).toBe("sk-set");
  });
});

describe("versions", () => {
  it("parses and compares", () => {
    expect(parseVersion("2.1.347 (Claude Code)")).toBe("2.1.347");
    expect(parseVersion("codex-cli 0.177.4")).toBe("0.177.4");
    expect(compareVersions("2.1.10", "2.1.9")).toBe(1);
    expect(compareVersions("0.9.0", "0.10.0")).toBe(-1);
  });

  it("rejects old and known-broken versions", () => {
    const policy = { minimum: "1.2.0", broken: [{ version: "1.3.0", reason: "Breaks approvals." }] };
    expect(checkVersion("1.1.9", policy).ok).toBe(false);
    expect(checkVersion("1.3.0", policy)).toEqual({ ok: false, reason: "Breaks approvals." });
    expect(checkVersion("1.3.1", policy).ok).toBe(true);
  });
});

describe("executables", () => {
  it("finds an executable on a given PATH and reports its version", async () => {
    const dir = await mkdtemp(join(tmpdir(), "harness-bin-"));
    const bin = join(dir, "fake-agent");
    await writeFile(bin, "#!/bin/sh\necho '9.9.9 (Fake)'\n");
    await chmod(bin, 0o755);
    expect(await findExecutable("fake-agent", { path: dir })).toBe(bin);
    expect(await findExecutable("missing-agent", { path: dir })).toBeUndefined();
    const install = await resolveInstall({
      agent: "codex",
      executable: "fake-agent",
      installHint: "Install it.",
      path: dir,
    });
    expect(install).toEqual({ kind: "installed", path: bin, version: "9.9.9" });
  });

  it("merges PATH lists without duplicates", () => {
    expect(mergePaths("/a:/b", "/b:/c")).toBe("/a:/b:/c");
  });
});

describe("process groups", () => {
  it.skipIf(process.platform === "win32")("kills a process together with its children", async () => {
    const child = spawnGroup("/bin/sh", ["-c", "sleep 30 & echo $!; wait"]);
    const grandchildPid = await new Promise<number>((resolve) =>
      child.stdout?.once("data", (data: Buffer) => resolve(Number(String(data).trim()))),
    );
    await killGroup(child, 200);
    await new Promise((r) => setTimeout(r, 100));
    expect(() => process.kill(grandchildPid, 0)).toThrow();
  });

  it("runs a command to completion with input", async () => {
    const result = await runCommand("/bin/cat", [], { input: "hello" });
    expect(result).toMatchObject({ code: 0, stdout: "hello", timedOut: false });
  });
});

describe("checkEventStream", () => {
  const ok: AgentEvent[] = [
    { type: "turn.started", turnId: "t1" },
    { type: "item.updated", item: { id: "m1", turnId: "t1", kind: "agent-message", status: "in-progress", text: "" } },
    { type: "output.delta", itemId: "m1", chunk: "Hi" },
    { type: "item.updated", item: { id: "m1", turnId: "t1", kind: "agent-message", status: "completed", text: "Hi" } },
    { type: "turn.ended", turnId: "t1", status: "completed", reusable: true },
  ];

  it("accepts a well-formed turn", () => {
    expect(checkEventStream(ok)).toEqual([]);
  });

  it("reports unfinished items, pending requests and unended turns", () => {
    const bad: AgentEvent[] = [
      { type: "turn.started", turnId: "t1" },
      { type: "item.updated", item: { id: "c1", turnId: "t1", kind: "command", status: "in-progress", command: "ls", output: "" } },
      {
        type: "request.updated",
        request: { id: "r1", kind: "approval", turnId: "t1", status: "pending", subject: "command", title: "Run ls", options: ["accept"] },
      },
      { type: "turn.ended", turnId: "t1", status: "failed", reusable: true },
      { type: "turn.started", turnId: "t2" },
    ];
    const violations = checkEventStream(bad);
    expect(violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("cannot be declined"),
        expect.stringContaining("has no failure"),
        expect.stringContaining("request r1 still pending"),
        expect.stringContaining("item c1 still in progress"),
        "turn t2 never ended",
      ]),
    );
  });
});

describe("shared scenario suite", () => {
  /** A session that ignores Stop and leaves its command running. */
  function stubborn(): AgentSession {
    const events = new AsyncQueue<AgentEvent>();
    return {
      nativeId: "n",
      events,
      async startTurn(turn) {
        events.push({ type: "turn.started", turnId: turn.turnId });
        events.push({ type: "item.updated", item: { id: "p", turnId: turn.turnId, kind: "user-message", status: "completed", text: turn.text } });
        events.push({ type: "item.updated", item: { id: "c", turnId: turn.turnId, kind: "command", status: "in-progress", command: "sleep", output: "" } });
        events.push({ type: "turn.ended", turnId: turn.turnId, status: "completed", reusable: true });
      },
      async interrupt() {},
      async respond() {},
      async close() {
        events.end();
      },
    };
  }

  it("reports an adapter that ignores Stop", async () => {
    const run = await runScenario("interrupt", stubborn());
    expect(run.problems).toEqual(
      expect.arrayContaining([
        "turn ended completed, expected interrupted",
        "a command was left in progress",
        expect.stringMatching(/^conformance: .*still in progress/),
      ]),
    );
  });

  it("reports an adapter that never asks for approval", async () => {
    const run = await runScenario("approve-command", stubborn());
    expect(run.problems).toContain("no command approval resolved as accept");
  });
});
