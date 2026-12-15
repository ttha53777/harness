import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { DaemonService, git, type SessionView } from "../src/index.ts";
import type { GitHubCli, PullRequestInfo } from "../src/github.ts";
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

/** Stands in for `gh`: records what was asked, and answers from `state`. */
class FakeGitHub implements GitHubCli {
  created: Array<{ base: string; head: string; title: string; body: string; draft: boolean }> = [];
  state: PullRequestInfo["state"] = "open";
  signedIn = true;
  async status() {
    return this.signedIn ? ({ kind: "ready", account: "someone" } as const) : ({ kind: "signed-out" } as const);
  }
  async repository(): Promise<{ nameWithOwner: string; url: string } | null> {
    return { nameWithOwner: "someone/repo", url: "https://github.com/someone/repo" };
  }
  async createPullRequest(_cwd: string, input: { base: string; head: string; title: string; body: string; draft: boolean }) {
    this.created.push(input);
    return { number: 7, url: "https://github.com/someone/repo/pull/7", state: input.draft ? ("draft" as const) : ("open" as const) };
  }
  async pullRequest(_cwd: string, number: number) {
    return { number, url: `https://github.com/someone/repo/pull/${number}`, state: this.state };
  }
}

describe("Phase 4 daemon features", () => {
  let repo: string;
  let service: DaemonService;
  let projectId: string;
  let github: FakeGitHub;

  beforeEach(async () => {
    repo = await makeRepo();
    github = new FakeGitHub();
    service = await DaemonService.start({
      dataDir: await mkdtemp(join(tmpdir(), "harness-data-")),
      providers: [new EchoProvider("echo", "Echo", "CLAUDE.md"), new EchoProvider("other", "Other", "AGENTS.md")],
      overlapDebounceMs: 10,
      github,
    });
    projectId = (await service.handle("projects.add", { path: repo })).id;
  });

  const view = async (sessionId: string): Promise<SessionView> => (await service.handle("sessions.detail", { sessionId })).session;
  const ready = (id: string) => until(() => view(id), (s) => s.status === "ready", "ready");

  async function session(prompt: string, provider = "echo"): Promise<SessionView> {
    const created = await service.handle("sessions.create", { projectId, provider, mode: "ask", prompt });
    return ready(created.id);
  }

  describe("comparing attempts", () => {
    it("runs one task on several agents, each on a branch of its own from the same commit", async () => {
      const group = await service.handle("sessions.createGroup", {
        projectId,
        attempts: [{ provider: "echo" }, { provider: "other" }],
        mode: "ask",
        prompt: "Make the header sticky",
      });
      expect(group).toHaveLength(2);
      const [a, b] = await Promise.all(group.map((s) => ready(s.id)));
      expect(a!.groupId).toBeTruthy();
      expect(a!.groupId).toBe(b!.groupId);
      expect(a!.provider).toBe("echo");
      expect(b!.provider).toBe("other");
      expect(a!.title).toBe(b!.title);
      expect(a!.branch).not.toBe(b!.branch);
      expect(a!.branch).toMatch(/echo$/);
      expect(b!.branch).toMatch(/other$/);
      expect(await readFile(join(a!.cwd, "echo.txt"), "utf8")).toBe("Make the header sticky");
      expect(await readFile(join(b!.cwd, "echo.txt"), "utf8")).toBe("Make the header sticky");
      // Attempts at one task change the same files on purpose: that isn't an overlap to warn about.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect((await view(a!.id)).overlaps).toEqual([]);
      const other = await session("an unrelated task");
      const overlapped = await until(() => view(a!.id), (s) => s.overlaps.length === 1, "the real overlap");
      expect(overlapped.overlaps[0]!.sessionId).toBe(other.id);

      // Keep one: land it, then the other goes.
      await service.handle("sessions.land", { sessionId: a!.id, message: "Sticky header" });
      await service.handle("sessions.discard", { sessionId: b!.id });
      expect((await view(a!.id)).outcome).toBe("merged");
      expect((await view(b!.id)).outcome).toBe("discarded");
    });

    it("names the branches apart when one agent runs twice", async () => {
      const group = await service.handle("sessions.createGroup", {
        projectId,
        attempts: [{ provider: "echo", model: "fast" }, { provider: "echo", model: "slow" }],
        mode: "ask",
        prompt: "Twice",
      });
      const branches = group.map((s) => s.branch);
      expect(new Set(branches).size).toBe(2);
      expect(branches[0]).toMatch(/fast$/);
      expect(branches[1]).toMatch(/slow$/);
    });

    it("refuses a group with an agent that doesn't exist, and starts nothing", async () => {
      await expect(
        service.handle("sessions.createGroup", { projectId, attempts: [{ provider: "echo" }, { provider: "nope" }], mode: "ask", prompt: "x" }),
      ).rejects.toThrow(/nope/);
      expect((await service.handle("app.state", {})).sessions).toEqual([]);
    });
  });

  describe("context from other sessions", () => {
    it("gives the agent another session's task, summary and diff with the prompt", async () => {
      const source = await session("the source text");
      EchoSession.notes.length = 0;
      const target = await service.handle("sessions.create", {
        projectId,
        provider: "other",
        mode: "ask",
        prompt: "build on it",
        contextFrom: [source.id],
      });
      await ready(target.id);
      const note = EchoSession.notes.at(-1)!;
      expect(note).toContain(`title="the source text"`);
      expect(note).toContain("Task:\nthe source text");
      expect(note).toContain("Its last message:\necho the source text");
      expect(note).toMatch(/```diff\n[\s\S]*\+the source text/);
      // Only for the agent: the user's own words in the transcript stay as typed.
      const detail = await service.handle("sessions.detail", { sessionId: target.id });
      expect(detail.items.find((i) => i.kind === "user-message")).toMatchObject({ text: "build on it" });
    });

    it("adds context to a later message, but never a session's own", async () => {
      const source = await session("first");
      const target = await session("second");
      EchoSession.notes.length = 0;
      await service.handle("sessions.send", { sessionId: target.id, text: "more", contextFrom: [source.id, target.id] });
      await until(async () => EchoSession.notes.length, (n) => n === 1, "the note");
      expect(EchoSession.notes[0]).toContain(`title="first"`);
      expect(EchoSession.notes[0]).not.toContain(`title="second"`);
    });
  });

  describe("pull requests", () => {
    let remote: string;
    beforeEach(async () => {
      remote = await realpath(await mkdtemp(join(tmpdir(), "harness-remote-")));
      await git(remote, ["init", "-q", "--bare", "-b", "main"]);
      await git(repo, ["remote", "add", "origin", remote]);
      await git(repo, ["push", "-q", "origin", "main"]);
    });

    it("commits as the user, pushes the branch and opens the pull request", async () => {
      const s = await session("the change");
      const opened = await service.handle("sessions.openPr", { sessionId: s.id, title: "Make the change", body: "Why it's needed.", draft: false });
      expect(opened.pr).toEqual({ number: 7, url: "https://github.com/someone/repo/pull/7", state: "open", unpushed: false });
      expect(github.created).toEqual([{ base: "main", head: s.branch, title: "Make the change", body: "Why it's needed.", draft: false }]);
      // The branch is on the remote, with the change, committed under the repository's own identity.
      expect(await git(remote, ["show", `${s.branch}:echo.txt`])).toBe("the change");
      expect((await git(remote, ["log", "-1", "--format=%an <%ae>|%s", s.branch!])).trim()).toBe("Test <test@example.com>|Make the change");
      // The session stays open for follow-ups.
      expect(opened.outcome).toBeNull();
    });

    it("shows what's unpushed and pushes it to the same pull request", async () => {
      const s = await session("one");
      await service.handle("sessions.openPr", { sessionId: s.id, title: "One", body: "", draft: true });
      await service.handle("sessions.send", { sessionId: s.id, text: "two" });
      const behind = await until(() => view(s.id), (v) => v.status === "ready" && v.pr?.unpushed === true, "unpushed");
      expect(behind.pr?.state).toBe("draft");
      github.state = "draft";
      const pushed = await service.handle("sessions.pushPr", { sessionId: s.id, message: "Two" });
      expect(pushed.pr?.unpushed).toBe(false);
      expect(await git(remote, ["show", `${s.branch}:echo.txt`])).toBe("two");
      expect(github.created).toHaveLength(1);
    });

    it("cleans up once the pull request is merged and nothing is left unpushed", async () => {
      const s = await session("merge me");
      await service.handle("sessions.openPr", { sessionId: s.id, title: "Merge me", body: "", draft: false });
      github.state = "merged";
      const done = await service.handle("sessions.refreshPr", { sessionId: s.id });
      expect(done.outcome).toBe("merged");
      expect(done.status).toBe("landed");
      expect(done.pr?.state).toBe("merged");
      expect(await git(repo, ["worktree", "list"])).not.toContain(s.cwd);
    });

    it("keeps a merged session open when there's work that wasn't pushed", async () => {
      const s = await session("first");
      await service.handle("sessions.openPr", { sessionId: s.id, title: "First", body: "", draft: false });
      await writeFile(join(s.cwd, "later.txt"), "not pushed\n");
      github.state = "merged";
      const kept = await service.handle("sessions.refreshPr", { sessionId: s.id });
      expect(kept.outcome).toBeNull();
      expect(kept.pr?.state).toBe("merged");
      expect(await readFile(join(s.cwd, "later.txt"), "utf8")).toBe("not pushed\n");
    });

    it("says what to do when the GitHub CLI isn't signed in", async () => {
      const s = await session("x");
      github.signedIn = false;
      await expect(service.handle("sessions.openPr", { sessionId: s.id, title: "X", body: "", draft: false })).rejects.toThrow(/gh auth login/);
      expect((await view(s.id)).pr).toBeNull();
    });

    it("needs a GitHub remote", async () => {
      await git(repo, ["remote", "remove", "origin"]);
      github.repository = async () => null;
      expect(await service.handle("github.status", { projectId })).toEqual({ kind: "no-remote" });
    });
  });

  describe("project instructions", () => {
    it("reports each agent's file and what a shared AGENTS.md would hold", async () => {
      await writeFile(join(repo, "CLAUDE.md"), "# Rules\n\nUse pnpm.\n");
      const view = await service.handle("instructions.read", { projectId });
      expect(view.state).toBe("partial");
      expect(view.agents).toEqual([
        { id: "echo", label: "Echo", file: "CLAUDE.md", reads: true },
        { id: "other", label: "Other", file: "AGENTS.md", reads: false },
      ]);
      expect(view.proposed).toBe("# Rules\n\nUse pnpm.");
      expect(view.uncommitted).toEqual(["CLAUDE.md"]);
    });

    it("brings both files together into AGENTS.md, points CLAUDE.md at it and commits them", async () => {
      await writeFile(join(repo, "AGENTS.md"), "Run the tests.\n");
      await writeFile(join(repo, "CLAUDE.md"), "Use pnpm.\n");
      await writeFile(join(repo, "notes.txt"), "the user's own work in progress\n");
      const before = await service.handle("instructions.read", { projectId });
      expect(before.proposed).toBe("Run the tests.\n\nUse pnpm.");
      const after = await service.handle("instructions.save", { projectId, content: before.proposed, commit: true });
      expect(after.state).toBe("shared");
      expect(after.uncommitted).toEqual([]);
      expect(await readFile(join(repo, "AGENTS.md"), "utf8")).toBe("Run the tests.\n\nUse pnpm.\n");
      expect(await readFile(join(repo, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
      expect((await git(repo, ["show", "--name-only", "--format=%s", "HEAD"])).trim().split("\n")).toEqual([
        "Share agent instructions in AGENTS.md",
        "",
        "AGENTS.md",
        "CLAUDE.md",
      ]);
      // Nothing else of the user's was committed.
      expect(await git(repo, ["status", "--porcelain"])).toBe("?? notes.txt\n");

      // Edits after that touch only AGENTS.md.
      const edited = await service.handle("instructions.save", { projectId, content: "Run the tests.\nUse pnpm.\nBe brief.", commit: false });
      expect(edited.uncommitted).toEqual(["AGENTS.md"]);
      expect(await readFile(join(repo, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
    });

    it("keeps a CLAUDE.md that already imports AGENTS.md as it is", async () => {
      await writeFile(join(repo, "AGENTS.md"), "Shared.\n");
      await writeFile(join(repo, "CLAUDE.md"), "@AGENTS.md\n\nClaude only: be terse.\n");
      const view = await service.handle("instructions.read", { projectId });
      expect(view.state).toBe("shared");
      expect(view.proposed).toBe("Shared.");
      await service.handle("instructions.save", { projectId, content: "Shared, edited.", commit: false });
      expect(await readFile(join(repo, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n\nClaude only: be terse.\n");
    });

    it("leaves out extra agents that aren't installed", async () => {
      class Missing extends EchoProvider {
        readonly optional = true;
        override async status() {
          return { install: { kind: "not-installed" as const, installHint: "" } };
        }
      }
      const other = await DaemonService.start({
        dataDir: await mkdtemp(join(tmpdir(), "harness-data-")),
        providers: [new EchoProvider("echo", "Echo", "CLAUDE.md"), new Missing("gemini", "Gemini", "GEMINI.md")],
      });
      const id = (await other.handle("projects.add", { path: repo })).id;
      await writeFile(join(repo, "CLAUDE.md"), "Use pnpm.\n");
      const view = await other.handle("instructions.read", { projectId: id });
      expect(view.agents.map((agent) => agent.id)).toEqual(["echo"]);
      await other.handle("instructions.save", { projectId: id, content: "Use pnpm.", commit: false });
      await expect(readFile(join(repo, "GEMINI.md"), "utf8")).rejects.toThrow();
      await other.stop();
    });

    it("reports a repository with no instructions", async () => {
      const view = await service.handle("instructions.read", { projectId });
      expect(view.state).toBe("none");
      expect(view.proposed).toBe("");
      expect(view.branch).toBe("main");
    });
  });
});
