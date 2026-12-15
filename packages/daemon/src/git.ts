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
    await git(input.worktree, ["commit-tree", tree, "-p", head, "-m", input.message], {
      env: {
        GIT_AUTHOR_NAME: "Harness",
        GIT_AUTHOR_EMAIL: "harness@localhost",
        GIT_COMMITTER_NAME: "Harness",
        GIT_COMMITTER_EMAIL: "harness@localhost",
      },
    })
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
  const numstat = await git(input.worktree, ["diff", "--numstat", "-z", "--no-renames", input.baseCommit, tree]);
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
  const patch = await git(input.worktree, ["diff", "--no-color", "--no-renames", input.baseCommit, tree]);
  return { files, patch };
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
