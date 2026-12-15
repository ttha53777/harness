import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { DaemonService, git, type SessionView } from "../src/index.ts";
import { EchoProvider, EchoSession } from "./echo-provider.ts";

async function makeRepo(): Promise<string> {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "harness-repo-")));
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await writeFile(join(repo, "README.md"), "hello\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, what: string): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (ok(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("Phase 2 daemon features", () => {
  let repo: string;
  let service: DaemonService;
  let projectId: string;

  beforeEach(async () => {
    repo = await makeRepo();
    service = await DaemonService.start({
      dataDir: await mkdtemp(join(tmpdir(), "harness-data-")),
      providers: [new EchoProvider()],
      overlapDebounceMs: 10,
    });
    projectId = (await service.handle("projects.add", { path: repo })).id;
  });

  const view = async (sessionId: string): Promise<SessionView> => (await service.handle("sessions.detail", { sessionId })).session;

  async function session(prompt: string): Promise<SessionView> {
    const created = await service.handle("sessions.create", { projectId, provider: "echo", mode: "ask", prompt });
    return until(() => view(created.id), (s) => s.status === "ready", `${prompt} to be ready`);
  }

  it("tells sessions whose edits to one file would conflict", async () => {
    const a = await session("one way");
    const b = await session("another way");
    const checked = (s: SessionView) => s.overlaps.length === 1 && s.overlaps[0]!.conflicts !== null;
    const [av, bv] = [await until(() => view(a.id), checked, "a's check"), await until(() => view(b.id), checked, "b's check")];
    expect(av.overlaps).toEqual([{ sessionId: b.id, files: ["echo.txt"], conflicts: ["echo.txt"] }]);
    expect(bv.overlaps).toEqual([{ sessionId: a.id, files: ["echo.txt"], conflicts: ["echo.txt"] }]);
    // Nothing on disk moved: both worktrees still hold their own text, and no refs were added.
    expect(await readFile(join(a.cwd, "echo.txt"), "utf8")).toBe("one way");
    expect(await readFile(join(b.cwd, "echo.txt"), "utf8")).toBe("another way");
    expect(await git(repo, ["for-each-ref", "--format=%(refname)", "refs/heads/"])).not.toMatch(/snapshot/);
  });

  it("tells a clean overlap from a conflict", async () => {
    const a = await session("same text");
    const b = await session("same text");
    const settled = await until(() => view(a.id), (s) => s.overlaps[0]?.conflicts !== null && s.overlaps.length === 1, "check");
    expect(settled.overlaps).toEqual([{ sessionId: b.id, files: ["echo.txt"], conflicts: [] }]);
  });

  it("warns when the base branch moves on and now conflicts", async () => {
    const a = await session("first");
    const b = await session("second");
    await service.handle("sessions.land", { sessionId: a.id, message: "Land a" });
    const after = await until(() => view(b.id), (s) => s.baseConflicts.length > 0, "b's base conflict");
    expect(after.baseConflicts).toEqual(["echo.txt"]);
    expect(after.overlaps).toEqual([]);

    // The agent brings in main and keeps its own text: no file changes, only history.
    const id = ["-c", "user.name=Agent", "-c", "user.email=agent@example.com"];
    await git(b.cwd, ["add", "-A"]);
    await git(b.cwd, [...id, "commit", "-q", "-m", "second"]);
    await git(b.cwd, [...id, "merge", "-q", "-X", "ours", "-m", "Merge main", "main"]);
    await service.handle("sessions.send", { sessionId: b.id, text: "second" });
    const merged = await until(() => view(b.id), (s) => s.status === "ready" && s.baseConflicts.length === 0, "the warning to clear");
    // Its diff is measured from main as it is now: only its own change.
    const changes = await service.handle("sessions.changes", { sessionId: b.id });
    expect(changes.files.map((f) => f.path)).toEqual(["echo.txt"]);
    expect(changes.patch).toMatch(/-first\n?[\s\S]*\+second/);
    expect(merged.diff).toMatchObject({ files: 1 });
  });

  it("reverts a turn's files from its checkpoint and tells the agent next time", async () => {
    const s = await session("first");
    await service.handle("sessions.send", { sessionId: s.id, text: "second" });
    await until(() => readFile(join(s.cwd, "echo.txt"), "utf8"), (text) => text === "second", "second turn");
    const detail = await until(
      () => service.handle("sessions.detail", { sessionId: s.id }),
      (d) => d.turns.length === 2 && d.turns.every((t) => t.status === "completed"),
      "two turns",
    );
    expect(detail.turns.map((t) => t.revertible)).toEqual([true, true]);

    await service.handle("sessions.revert", { sessionId: s.id, turnId: detail.turns[1]!.id });
    expect(await readFile(join(s.cwd, "echo.txt"), "utf8")).toBe("first");
    const reverted = await service.handle("sessions.detail", { sessionId: s.id });
    expect(reverted.turns.map((t) => [t.reverted, t.revertible])).toEqual([
      [false, true],
      [true, false],
    ]);
    await expect(service.handle("sessions.revert", { sessionId: s.id, turnId: detail.turns[1]!.id })).rejects.toThrow(/already reverted/);

    // Back to before the first message: the file the agent created goes away.
    await service.handle("sessions.revert", { sessionId: s.id, turnId: detail.turns[0]!.id });
    await expect(readFile(join(s.cwd, "echo.txt"), "utf8")).rejects.toThrow();
    expect((await view(s.id)).diff).toMatchObject({ files: 0 });

    const before = EchoSession.notes.length;
    await service.handle("sessions.send", { sessionId: s.id, text: "third" });
    await until(async () => EchoSession.notes.length, (n) => n > before, "note");
    expect(EchoSession.notes.at(-1)).toMatch(/reverted every file .* before their message "first"/);
    const last = (await service.handle("sessions.detail", { sessionId: s.id })).items.filter((i) => i.kind === "user-message").at(-1);
    expect(last).toMatchObject({ text: "third" });
  });

  it("opens a shell in the session's worktree", async () => {
    const s = await session("shell");
    const outputs: string[] = [];
    service.subscribe((event) => {
      if (event.type === "terminal.output") outputs.push(event.data);
    });
    const { terminalId } = await service.handle("terminal.open", { sessionId: s.id, cols: 80, rows: 24 });
    await service.handle("terminal.write", { id: terminalId, data: "pwd; exit\r" });
    await until(async () => outputs.join(""), (text) => text.includes(s.cwd), "pwd output");
  });
});
