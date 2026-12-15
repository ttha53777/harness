import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { runCommand } from "@harness/agent-host";

export class GitError extends Error {
  constructor(
    readonly args: ReadonlyArray<string>,
    readonly stderr: string,
  ) {
    super(`git ${args[0] ?? ""} failed: ${stderr.trim().split("\n").at(-1) ?? "unknown error"}`);
  }
}

/** Runs git with the user's own config and hooks. */
export async function git(
  cwd: string,
  args: ReadonlyArray<string>,
  options: { readonly env?: Record<string, string>; readonly input?: string } = {},
): Promise<string> {
  const result = await runCommand("git", args, {
    cwd,
    env: { ...(process.env as Record<string, string>), ...options.env, GIT_TERMINAL_PROMPT: "0" },
    timeoutMs: 120_000,
    ...(options.input === undefined ? {} : { input: options.input }),
  });
  if (result.code !== 0) throw new GitError(args, result.stderr || result.stdout);
  return result.stdout;
}

/** The repository root containing `path`, or undefined when it isn't in a git repository. */
export async function repositoryRoot(path: string): Promise<string | undefined> {
  try {
    return (await git(path, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    return undefined;
  }
}

export function slugify(text: string, maxLength = 40): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");
  return slug || "session";
}

export interface Worktree {
  readonly path: string;
  readonly branch: string;
  /** The commit the session started from; its diff is measured against this. */
  readonly baseCommit: string;
  /** The branch the session started from, when it started from one. */
  readonly baseBranch: string | undefined;
}

/**
 * Creates `harness/<slug>` in a new worktree under `root`, branched from the
 * repository's current HEAD (or `baseRef`). Worktrees live outside the
 * repository so they never show up in its working tree.
 */
export async function createWorktree(input: {
  readonly repo: string;
  readonly root: string;
  readonly slug: string;
  readonly baseRef?: string;
}): Promise<Worktree> {
  const baseCommit = (await git(input.repo, ["rev-parse", "--verify", `${input.baseRef ?? "HEAD"}^{commit}`])).trim();
  const baseBranch = input.baseRef
    ? undefined
    : (await git(input.repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim() || undefined;
  const repoKey = `${basename(input.repo)}-${createHash("sha256").update(input.repo).digest("hex").slice(0, 8)}`;
  await mkdir(join(input.root, repoKey), { recursive: true });

  for (let attempt = 0; ; attempt++) {
    const slug = attempt === 0 ? input.slug : `${input.slug}-${attempt + 1}`;
    const branch = `harness/${slug}`;
    const path = join(input.root, repoKey, slug);
    const taken = await git(input.repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])
      .then(() => true)
      .catch(() => false);
    if (taken) continue;
    try {
      await git(input.repo, ["worktree", "add", "-b", branch, path, baseCommit]);
      return { path, branch, baseCommit, baseBranch };
    } catch (error) {
      if (attempt >= 20 || !(error instanceof GitError) || !/already exists/.test(error.stderr)) throw error;
    }
  }
}

/** Removes a worktree and, unless kept, its branch. Changes in it are lost. */
export async function removeWorktree(input: {
  readonly repo: string;
  readonly worktree: Pick<Worktree, "path" | "branch">;
  readonly keepBranch?: boolean;
}): Promise<void> {
  await git(input.repo, ["worktree", "remove", "--force", input.worktree.path]).catch(async (error) => {
    // Already gone from disk: prune git's record of it.
    await rm(input.worktree.path, { recursive: true, force: true });
    await git(input.repo, ["worktree", "prune"]);
    if (!(error instanceof GitError)) throw error;
  });
  if (!input.keepBranch) await git(input.repo, ["branch", "-D", input.worktree.branch]).catch(() => undefined);
}

/**
 * Writes the worktree's full state, untracked files included and ignored files
 * excluded, as a tree, without touching its index, HEAD or files.
 */
export async function snapshotTree(worktree: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "harness-index-"));
  const env = { GIT_INDEX_FILE: join(dir, "index") };
  try {
    await git(worktree, ["read-tree", "HEAD"], { env });
    await git(worktree, ["add", "-A", "--", "."], { env });
    return (await git(worktree, ["write-tree"], { env })).trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const HARNESS_IDENTITY = {
  GIT_AUTHOR_NAME: "Harness",
  GIT_AUTHOR_EMAIL: "harness@localhost",
  GIT_COMMITTER_NAME: "Harness",
  GIT_COMMITTER_EMAIL: "harness@localhost",
};

/**
 * A commit object holding `tree` on top of the worktree's HEAD, for git
 * commands that need commits (such as merge-tree). No ref points at it and
 * nothing in the worktree changes; git cleans it up in time.
 */
export async function snapshotCommit(worktree: string, tree: string, head: string): Promise<string> {
  return (await git(worktree, ["commit-tree", tree, "-p", head, "-m", "Harness snapshot"], { env: HARNESS_IDENTITY })).trim();
}

/**
 * Merges two commits in memory, the way landing does, and reports the files
 * that would conflict. Nothing on disk or in any branch changes.
 */
export async function mergeConflicts(repo: string, ours: string, theirs: string): Promise<string[]> {
  const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", ours, theirs];
  const result = await runCommand("git", args, {
    cwd: repo,
    env: { ...(process.env as Record<string, string>), GIT_TERMINAL_PROMPT: "0" },
    timeoutMs: 120_000,
  });
  if (result.code === 0) return [];
  if (result.code !== 1) throw new GitError(args, result.stderr || result.stdout);
  // The first line is the merged tree; the rest name the conflicted files.
  return [...new Set(result.stdout.split("\n").slice(1).filter(Boolean))];
}

/** The commit a branch points at, or undefined if it doesn't exist. */
export async function headCommit(worktree: string): Promise<string> {
  return (await git(worktree, ["rev-parse", "HEAD"])).trim();
}

export async function branchTip(repo: string, branch: string): Promise<string | undefined> {
  try {
    return (await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`])).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the session's changes are measured against: where its branch and the
 * base branch last met. That's where it started, until its agent merges in a
 * newer base; then only the session's own work shows.
 */
export async function diffBase(input: {
  readonly worktree: string;
  readonly baseCommit: string;
  readonly baseBranch: string | null;
}): Promise<string> {
  if (!input.baseBranch) return input.baseCommit;
  try {
    return (await git(input.worktree, ["merge-base", "HEAD", `refs/heads/${input.baseBranch}`])).trim() || input.baseCommit;
  } catch {
    return input.baseCommit;
  }
}

/**
 * Saves a checkpoint of the worktree to a hidden ref. It never adds a commit
 * to the session's branch.
 */
export async function createCheckpoint(input: {
  readonly worktree: string;
  readonly ref: string;
  readonly message: string;
}): Promise<string> {
  const tree = await snapshotTree(input.worktree);
  const head = (await git(input.worktree, ["rev-parse", "HEAD"])).trim();
  const commit = (
    await git(input.worktree, ["commit-tree", tree, "-p", head, "-m", input.message], { env: HARNESS_IDENTITY })
  ).trim();
  await git(input.worktree, ["update-ref", input.ref, commit]);
  return commit;
}

/**
 * Puts the worktree's files back to a checkpoint. Files created since are
 * removed; ignored files (dependencies, build output) are left alone.
 */
export async function restoreCheckpoint(input: { readonly worktree: string; readonly commit: string }): Promise<void> {
  await git(input.worktree, ["restore", `--source=${input.commit}`, "--staged", "--worktree", "--", "."]);
  await git(input.worktree, ["clean", "-fd", "--", "."]);
  await git(input.worktree, ["reset", "--quiet"]);
}

export interface FileStat {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  /** True for binary files, whose line counts are unknown. */
  readonly binary: boolean;
}

/** What the session changed since `baseCommit`, untracked files included. */
export async function changesSince(input: { readonly worktree: string; readonly baseCommit: string }): Promise<{
  readonly files: FileStat[];
  readonly patch: string;
}> {
  const tree = await snapshotTree(input.worktree);
  return { files: await changedFiles(input.worktree, input.baseCommit, tree), patch: await diffPatch(input.worktree, input.baseCommit, tree) };
}

/** Files that differ between a commit and a tree, with line counts. */
export async function changedFiles(worktree: string, base: string, tree: string): Promise<FileStat[]> {
  const numstat = await git(worktree, ["diff", "--numstat", "-z", "--no-renames", base, tree]);
  const files: FileStat[] = [];
  for (const entry of numstat.split("\0")) {
    const match = entry.match(/^(\d+|-)\t(\d+|-)\t(.+)$/s);
    if (!match) continue;
    const [, added, removed, path] = match as unknown as [string, string, string, string];
    files.push({
      path,
      added: added === "-" ? 0 : Number(added),
      removed: removed === "-" ? 0 : Number(removed),
      binary: added === "-",
    });
  }
  return files;
}

export async function diffPatch(worktree: string, base: string, tree: string): Promise<string> {
  return git(worktree, ["diff", "--no-color", "--no-renames", base, tree]);
}

/** Runs a project's setup command in a new worktree (installing dependencies, copying env files). */
export async function runSetup(input: {
  readonly worktree: string;
  readonly repo: string;
  readonly command: string;
  readonly env?: Record<string, string>;
  readonly timeoutMs?: number;
}): Promise<{ readonly ok: boolean; readonly output: string }> {
  const shell = process.env.SHELL || "/bin/sh";
  const result = await runCommand(shell, ["-lc", input.command], {
    cwd: input.worktree,
    env: {
      ...(process.env as Record<string, string>),
      ...input.env,
      HARNESS_WORKTREE: input.worktree,
      HARNESS_REPO: input.repo,
    },
    timeoutMs: input.timeoutMs ?? 10 * 60_000,
  });
  return { ok: result.code === 0, output: `${result.stdout}${result.stderr}` };
}

export class LandError extends Error {
  constructor(
    readonly reason: "conflict" | "dirty-checkout" | "no-changes" | "no-identity" | "base-moved",
    message: string,
  ) {
    super(message);
  }
}

/** The worktree (if any) that has `branch` checked out. */
async function checkoutOf(repo: string, branch: string): Promise<string | undefined> {
  const list = await git(repo, ["worktree", "list", "--porcelain"]);
  let path: string | undefined;
  for (const line of list.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    if (line === `branch refs/heads/${branch}`) return path;
  }
  return undefined;
}

/**
 * Lands a session as one commit on its base branch. The session's changes,
 * untracked files included, are committed on the session branch, merged with
 * the base branch's current tip without touching any checkout, and squashed
 * into a single commit. If the base branch is checked out, that checkout is
 * fast-forwarded; git refuses (and nothing changes) if it has local edits to
 * the same files.
 */
export async function landSquash(input: {
  readonly repo: string;
  readonly worktree: string;
  readonly baseBranch: string;
  readonly message: string;
}): Promise<string> {
  // 1. Commit everything on the session branch.
  if ((await git(input.worktree, ["status", "--porcelain"])).trim() !== "") {
    await git(input.worktree, ["add", "-A"]);
    try {
      await git(input.worktree, ["commit", "--quiet", "--no-verify", "-m", input.message]);
    } catch (error) {
      if (error instanceof GitError && /user\.(name|email)|identity/i.test(error.stderr)) {
        throw new LandError("no-identity", "Git doesn't know who you are. Set user.name and user.email, then land again.");
      }
      throw error;
    }
  }
  const head = (await git(input.worktree, ["rev-parse", "HEAD"])).trim();
  const base = (await git(input.repo, ["rev-parse", `refs/heads/${input.baseBranch}`])).trim();
  if ((await git(input.repo, ["rev-list", "--count", `${base}..${head}`])).trim() === "0") {
    throw new LandError("no-changes", "This session has no changes to land.");
  }

  // 2. Merge with the base tip in memory.
  let tree: string;
  try {
    tree = (await git(input.repo, ["merge-tree", "--write-tree", "--no-messages", base, head])).trim().split("\n")[0]!;
  } catch (error) {
    if (error instanceof GitError) {
      throw new LandError("conflict", `These changes conflict with ${input.baseBranch}. Ask the agent to rebase onto it, then land again.`);
    }
    throw error;
  }
  let commit: string;
  try {
    commit = (await git(input.repo, ["commit-tree", tree, "-p", base, "-F", "-"], { input: `${input.message}\n` })).trim();
  } catch (error) {
    if (error instanceof GitError && /user\.(name|email)|identity/i.test(error.stderr)) {
      throw new LandError("no-identity", "Git doesn't know who you are. Set user.name and user.email, then land again.");
    }
    throw error;
  }

  // 3. Move the base branch.
  const checkout = await checkoutOf(input.repo, input.baseBranch);
  if (checkout) {
    try {
      await git(checkout, ["merge", "--ff-only", "--quiet", commit]);
    } catch (error) {
      if (error instanceof GitError) {
        throw new LandError(
          "dirty-checkout",
          `Your ${input.baseBranch} checkout has uncommitted changes to the same files. Commit or stash them, then land again.`,
        );
      }
      throw error;
    }
  } else {
    try {
      await git(input.repo, ["update-ref", `refs/heads/${input.baseBranch}`, commit, base]);
    } catch (error) {
      if (error instanceof GitError) throw new LandError("base-moved", `${input.baseBranch} moved while landing. Land again.`);
      throw error;
    }
  }
  return commit;
}

/** Deletes every ref under `prefix`, such as a session's checkpoints. */
export async function deleteRefs(repo: string, prefix: string): Promise<void> {
  const refs = (await git(repo, ["for-each-ref", "--format=%(refname)", prefix])).split("\n").filter(Boolean);
  if (refs.length === 0) return;
  await git(repo, ["update-ref", "--stdin"], { input: refs.map((ref) => `delete ${ref}\n`).join("") });
}

/** The installed git's version, or undefined when git can't be run. */
export async function gitVersion(): Promise<string | undefined> {
  try {
    return (await git(process.cwd(), ["--version"])).match(/(\d+\.\d+(\.\d+)?)/)?.[1];
  } catch {
    return undefined;
  }
}

/**
 * Commits everything in a worktree to its branch, as the user (their own git
 * name and email), for a pull request. Returns the new HEAD, or the old one
 * when there was nothing to commit.
 */
export async function commitWorktree(worktree: string, message: string): Promise<string> {
  await git(worktree, ["add", "-A"]);
  const staged = await runCommand("git", ["diff", "--cached", "--quiet"], { cwd: worktree });
  if (staged.code !== 0) await git(worktree, ["commit", "-q", "-m", message]);
  return headCommit(worktree);
}

/** The remote a checkout pushes to: origin when there is one. */
export async function pushRemote(repo: string): Promise<string | undefined> {
  const remotes = (await git(repo, ["remote"])).split("\n").map((line) => line.trim()).filter(Boolean);
  return remotes.includes("origin") ? "origin" : remotes[0];
}

/** Pushes a branch and sets it to track the remote one. */
export async function pushBranch(worktree: string, remote: string, branch: string): Promise<void> {
  await git(worktree, ["push", "-q", "-u", remote, `HEAD:refs/heads/${branch}`]);
}
