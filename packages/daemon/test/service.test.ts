import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { DaemonService, git, titleFromPrompt, type DaemonEvent, type SessionView } from "../src/index.ts";
import { EchoProvider } from "./echo-provider.ts";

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

describe("DaemonService", () => {
  let repo: string;
  let service: DaemonService;
  let events: DaemonEvent[];

  beforeEach(async () => {
    repo = await makeRepo();
    service = await DaemonService.start({ dataDir: await mkdtemp(join(tmpdir(), "harness-data-")), providers: [new EchoProvider()] });
    events = [];
    service.subscribe((event) => events.push(event));
  });

  async function settled(sessionId: string, status: SessionView["status"]): Promise<SessionView> {
    for (let i = 0; i < 200; i++) {
      const { session } = await service.handle("sessions.detail", { sessionId });
      if (session.status === status) return session;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`session never became ${status}`);
  }

  async function start(prompt = "hi") {
    const project = await service.handle("projects.add", { path: repo });
    const session = await service.handle("sessions.create", { projectId: project.id, provider: "echo", mode: "ask", prompt });
    return { project, session: await settled(session.id, "ready") };
  }

  it("rejects malformed requests before running anything", async () => {
    await expect(service.handle("sessions.send", { sessionId: "x" })).rejects.toThrow(/Invalid request sessions.send/);
    await expect(service.handle("nope" as never, {})).rejects.toThrow(/Unknown request/);
  });

  it("runs a session to ready, shows its changes and lands them as one commit", async () => {
    const { session } = await start("Say hi");
    expect(session).toMatchObject({ title: "Say hi", branch: "harness/say-hi", baseBranch: "main", diff: { files: 1, added: 1 } });
    expect(events.some((e) => e.type === "agent" && e.event.type === "output.delta")).toBe(true);

    const changes = await service.handle("sessions.changes", { sessionId: session.id });
    expect(changes.files).toEqual([{ path: "echo.txt", added: 1, removed: 0, binary: false }]);

    const landed = await service.handle("sessions.land", { sessionId: session.id, message: "Add echo" });
    expect(landed).toMatchObject({ status: "landed", outcome: "merged" });
    expect(await readFile(join(repo, "echo.txt"), "utf8")).toBe("Say hi");
    expect((await git(repo, ["log", "--format=%s"])).trim().split("\n")).toEqual(["Add echo", "init"]);
    expect(existsSync(session.cwd)).toBe(false);
    expect(await git(repo, ["branch", "--list", "harness/*"])).toBe("");
    expect(await git(repo, ["for-each-ref", "refs/harness/"])).toBe("");
    await expect(service.handle("sessions.send", { sessionId: session.id, text: "more" })).rejects.toThrow(/was landed/);
  });

  it("lands onto a base branch that isn't checked out, without touching the checkout", async () => {
    const { session } = await start();
    await git(repo, ["checkout", "-q", "-b", "other"]);
    await service.handle("sessions.land", { sessionId: session.id, message: "Land elsewhere" });
    expect(await git(repo, ["log", "-1", "--format=%s", "main"])).toBe("Land elsewhere\n");
    expect(existsSync(join(repo, "echo.txt"))).toBe(false);
  });

  it("refuses to land over uncommitted edits to the same file, and changes nothing", async () => {
    const { session } = await start();
    await writeFile(join(repo, "echo.txt"), "mine\n");
    await expect(service.handle("sessions.land", { sessionId: session.id, message: "x" })).rejects.toThrow(/uncommitted changes/);
    expect(await readFile(join(repo, "echo.txt"), "utf8")).toBe("mine\n");
    expect(await git(repo, ["log", "-1", "--format=%s", "main"])).toBe("init\n");
    expect((await service.handle("sessions.detail", { sessionId: session.id })).session.outcome).toBeNull();
  });

  it("reports a conflict with the base branch instead of landing", async () => {
    const { session } = await start();
    await writeFile(join(repo, "echo.txt"), "theirs\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-q", "-m", "theirs"]);
    await expect(service.handle("sessions.land", { sessionId: session.id, message: "x" })).rejects.toThrow(/conflict with main/);
  });

  it("discards a session and its worktree", async () => {
    const { session } = await start();
    const discarded = await service.handle("sessions.discard", { sessionId: session.id });
    expect(discarded).toMatchObject({ status: "landed", outcome: "discarded" });
    expect(existsSync(session.cwd)).toBe(false);
    expect(existsSync(join(repo, "echo.txt"))).toBe(false);
  });

  it("shows a session waiting on the user as needing them", async () => {
    const project = await service.handle("projects.add", { path: repo });
    const session = await service.handle("sessions.create", { projectId: project.id, provider: "echo", mode: "ask", prompt: "hold" });
    await settled(session.id, "needs-you");
  });
});

describe("titleFromPrompt", () => {
  it("uses the first line, cut at a word", () => {
    expect(titleFromPrompt("Fix the login bug\nmore detail")).toBe("Fix the login bug");
    expect(titleFromPrompt("Make the webhook dispatcher retry failed deliveries with exponential backoff and jitter")).toBe(
      "Make the webhook dispatcher retry failed deliveries with…",
    );
  });
});
