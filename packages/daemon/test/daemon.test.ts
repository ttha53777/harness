import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AsyncQueue } from "@harness/agent-host";
import type {
  AgentEvent,
  AgentProvider,
  AgentSession,
  RequestAnswer,
  SessionOptions,
  UserTurn,
} from "@harness/protocol";
import { beforeEach, describe, expect, it } from "vitest";

import {
  changesSince,
  createCheckpoint,
  createWorktree,
  git,
  removeWorktree,
  restoreCheckpoint,
  SessionManager,
  Store,
} from "../src/index.ts";

async function makeRepo(): Promise<string> {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "harness-repo-")));
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await writeFile(join(repo, "README.md"), "hello\n");
  await writeFile(join(repo, ".gitignore"), "node_modules/\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

describe("worktrees and checkpoints", () => {
  it("creates a worktree on its own branch, measures changes and restores checkpoints", async () => {
    const repo = await makeRepo();
    const root = await mkdtemp(join(tmpdir(), "harness-wt-"));
    const worktree = await createWorktree({ repo, root, slug: "fix-readme" });
    expect(worktree.branch).toBe("harness/fix-readme");
    expect(worktree.baseBranch).toBe("main");

    const again = await createWorktree({ repo, root, slug: "fix-readme" });
    expect(again.branch).toBe("harness/fix-readme-2");

    const before = await createCheckpoint({ worktree: worktree.path, ref: "refs/harness/test/1", message: "before" });
    await writeFile(join(worktree.path, "README.md"), "hello\nworld\n");
    await writeFile(join(worktree.path, "new.txt"), "new\n");
    await mkdir(join(worktree.path, "node_modules"));
    await writeFile(join(worktree.path, "node_modules", "dep.js"), "ignored\n");

    const changes = await changesSince({ worktree: worktree.path, baseCommit: worktree.baseCommit });
    expect(changes.files).toEqual([
      { path: "README.md", added: 1, removed: 0, binary: false },
      { path: "new.txt", added: 1, removed: 0, binary: false },
    ]);
    expect(changes.patch).toContain("+world");
    // Measuring changes doesn't stage anything.
    expect((await git(worktree.path, ["status", "--porcelain"])).split("\n").filter(Boolean).sort()).toEqual([
      "?? new.txt",
      " M README.md",
    ].sort());
    // The checkpoint is on a hidden ref, not the session's branch.
    expect((await git(worktree.path, ["rev-parse", "HEAD"])).trim()).toBe(worktree.baseCommit);

    await restoreCheckpoint({ worktree: worktree.path, commit: before });
    expect(await readFile(join(worktree.path, "README.md"), "utf8")).toBe("hello\n");
    expect(existsSync(join(worktree.path, "new.txt"))).toBe(false);
    expect(existsSync(join(worktree.path, "node_modules", "dep.js"))).toBe(true);

    await removeWorktree({ repo, worktree });
    expect(existsSync(worktree.path)).toBe(false);
    expect(await git(repo, ["branch", "--list", "harness/fix-readme"])).toBe("");
  });
});

/** A provider that answers every turn with one message, and remembers how it was opened. */
class EchoProvider implements AgentProvider {
  readonly id = "echo";
  readonly label = "Echo";
  readonly opened: SessionOptions[] = [];
  readonly auth = {
    status: async () => ({ kind: "signed-in" as const, method: "none" }),
    login: async () => {
      throw new Error("no");
    },
    logout: async () => ({ kind: "signed-out" as const, methods: [] }),
  };
  async status() {
    return { install: { kind: "installed" as const, path: "/bin/echo", version: "1.0.0" } };
  }
  async capabilities() {
    return { resume: true, steer: false, rollback: false, fork: false, plan: false, images: false, modes: [], models: [] };
  }
  async open(options: SessionOptions): Promise<AgentSession> {
    this.opened.push(options);
    return new EchoSession(options.resume?.nativeId ?? `native-${this.opened.length}`, options.cwd);
  }
}

class EchoSession implements AgentSession {
  readonly events = new AsyncQueue<AgentEvent>();
  #hold: ((answer: RequestAnswer) => void) | undefined;
  constructor(
    readonly nativeId: string,
    private readonly cwd: string,
  ) {
    this.events.push({ type: "session.updated", status: "ready", nativeId });
  }
  async startTurn(turn: UserTurn): Promise<void> {
    this.events.push({ type: "turn.started", turnId: turn.turnId });
    this.events.push({ type: "item.updated", item: { id: `${turn.turnId}:p`, turnId: turn.turnId, kind: "user-message", status: "completed", text: turn.text } });
    if (turn.text === "hold") {
      this.events.push({
        type: "request.updated",
        request: { id: "r1", kind: "approval", turnId: turn.turnId, status: "pending", subject: "command", title: "Run", options: ["accept", "decline"] },
      });
      this.events.push({ type: "item.updated", item: { id: `${turn.turnId}:c`, turnId: turn.turnId, kind: "command", status: "in-progress", command: "make", output: "" } });
      return; // Never ends: simulates the app quitting mid-turn.
    }
    await writeFile(join(this.cwd, "echo.txt"), turn.text);
    this.events.push({ type: "output.delta", itemId: `${turn.turnId}:a`, chunk: "ok" });
    this.events.push({ type: "item.updated", item: { id: `${turn.turnId}:a`, turnId: turn.turnId, kind: "agent-message", status: "completed", text: `echo ${turn.text}` } });
    this.events.push({ type: "turn.ended", turnId: turn.turnId, status: "completed", reusable: true });
  }
  async interrupt(): Promise<void> {}
  async respond(_id: string, answer: RequestAnswer): Promise<void> {
    this.#hold?.(answer);
  }
  async close(): Promise<void> {
    this.events.push({ type: "session.updated", status: "stopped" });
    this.events.end();
  }
}

describe("SessionManager", () => {
  let repo: string;
  let dir: string;

  beforeEach(async () => {
    repo = await makeRepo();
    dir = await mkdtemp(join(tmpdir(), "harness-state-"));
  });

  it("runs a session in a worktree, saves it, and resumes it by native id after a restart", async () => {
    const provider = new EchoProvider();
    let store = new Store(join(dir, "state.db"));
    let manager = new SessionManager({ store, providers: [provider], worktreeRoot: join(dir, "worktrees") });
    const project = await manager.addProject(repo);
    expect(await manager.addProject(join(repo, "."))).toEqual(project);

    const session = await manager.createSession({ projectId: project.id, provider: "echo", title: "Say hi", policy: { mode: "ask", interaction: "default" } });
    expect(session.branch).toBe("harness/say-hi");
    const live: AgentEvent[] = [];
    manager.subscribe(({ event }) => live.push(event));

    const first = await manager.sendTurn(session.id, "hi");
    expect(await manager.waitForTurn(first)).toEqual({ turnId: first, status: "completed" });
    expect(live.some((event) => event.type === "output.delta")).toBe(true);
    expect(await readFile(join(session.worktreePath!, "echo.txt"), "utf8")).toBe("hi");
    expect(existsSync(join(repo, "echo.txt"))).toBe(false);
    expect(store.session(session.id)?.nativeId).toBe("native-1");
    expect(store.turns(session.id)[0]).toMatchObject({ status: "completed", checkpoint: expect.stringMatching(/^[0-9a-f]{40}$/) });

    // A second turn that is still running, with a pending request, when Harness quits.
    const held = await manager.sendTurn(session.id, "hold");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.requests(session.id, "pending")).toHaveLength(1);
    store.close();

    store = new Store(join(dir, "state.db"));
    manager = new SessionManager({ store, providers: [provider], worktreeRoot: join(dir, "worktrees") });
    expect(store.session(session.id)?.status).toBe("stopped");
    expect(store.turns(session.id).find((turn) => turn.id === held)).toMatchObject({ status: "interrupted", failure: { kind: "process-exit" } });
    expect(store.requests(session.id, "pending")).toHaveLength(0);
    expect(store.items(session.id).find((item) => item.id === `${held}:c`)?.status).toBe("failed");

    const third = await manager.sendTurn(session.id, "again");
    expect(await manager.waitForTurn(third)).toMatchObject({ status: "completed" });
    expect(provider.opened.at(-1)?.resume).toEqual({ nativeId: "native-1" });
    expect(store.turns(session.id).map((turn) => turn.ordinal)).toEqual([1, 2, 3]);
    expect(store.items(session.id).filter((item) => item.kind === "agent-message").map((item) => (item as { text: string }).text)).toEqual([
      "echo hi",
      "echo again",
    ]);
    expect(store.events(session.id).some(({ event }) => event.type === "output.delta")).toBe(false);
    await manager.stopAll();
    store.close();
  });

  it("removes the worktree when the project's setup command fails", async () => {
    const store = new Store(join(dir, "state.db"));
    const manager = new SessionManager({ store, providers: [new EchoProvider()], worktreeRoot: join(dir, "worktrees") });
    const project = await manager.addProject(repo, "echo broken >&2; exit 4");
    await expect(
      manager.createSession({ projectId: project.id, provider: "echo", title: "x", policy: { mode: "ask", interaction: "default" } }),
    ).rejects.toThrow(/setup command failed:\nbroken/);
    expect(await git(repo, ["branch", "--list", "harness/*"])).toBe("");
    store.close();
  });
});
