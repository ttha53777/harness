import { findExecutable, loginShellPath, runCommand } from "@harness/agent-host";

/**
 * Pull requests go through the user's own GitHub CLI and git credentials.
 * Harness never sees a token: `gh` signs in, stores and uses its own.
 */
export type GitHubStatus =
  | { readonly kind: "missing" }
  | { readonly kind: "signed-out" }
  | { readonly kind: "ready"; readonly account: string | null };

export interface PullRequestInfo {
  readonly number: number;
  readonly url: string;
  readonly state: "open" | "draft" | "merged" | "closed";
}

export interface GitHubCli {
  status(): Promise<GitHubStatus>;
  /** The GitHub repository a checkout pushes to, or null when it has none. */
  repository(cwd: string): Promise<{ readonly nameWithOwner: string; readonly url: string } | null>;
  createPullRequest(
    cwd: string,
    input: { readonly base: string; readonly head: string; readonly title: string; readonly body: string; readonly draft: boolean },
  ): Promise<PullRequestInfo>;
  pullRequest(cwd: string, number: number): Promise<PullRequestInfo>;
}

export class GitHubError extends Error {}

/** The real `gh`, found on the user's login PATH. */
export class GhCli implements GitHubCli {
  #path: Promise<string | undefined> | undefined;

  async status(): Promise<GitHubStatus> {
    if (!(await this.#gh())) return { kind: "missing" };
    const result = await this.#run(undefined, ["auth", "status", "--hostname", "github.com"]);
    if (result.code !== 0) return { kind: "signed-out" };
    const account = /account (\S+)/.exec(`${result.stdout}\n${result.stderr}`)?.[1] ?? null;
    return { kind: "ready", account };
  }

  async repository(cwd: string): Promise<{ nameWithOwner: string; url: string } | null> {
    const result = await this.#run(cwd, ["repo", "view", "--json", "nameWithOwner,url"]);
    if (result.code !== 0) return null;
    try {
      const parsed = JSON.parse(result.stdout) as { nameWithOwner: string; url: string };
      return { nameWithOwner: parsed.nameWithOwner, url: parsed.url };
    } catch {
      return null;
    }
  }

  async createPullRequest(
    cwd: string,
    input: { base: string; head: string; title: string; body: string; draft: boolean },
  ): Promise<PullRequestInfo> {
    const args = ["pr", "create", "--base", input.base, "--head", input.head, "--title", input.title, "--body-file", "-"];
    if (input.draft) args.push("--draft");
    const result = await this.#run(cwd, args, input.body);
    if (result.code !== 0) throw new GitHubError(lastLine(result.stderr || result.stdout) ?? "GitHub refused the pull request.");
    const url = result.stdout.trim().split("\n").reverse().find((line) => /^https:\/\//.test(line.trim()))?.trim();
    const number = Number(/\/pull\/(\d+)/.exec(url ?? "")?.[1]);
    if (!url || !Number.isFinite(number)) throw new GitHubError("GitHub didn't say where the pull request is.");
    return this.pullRequest(cwd, number).catch(() => ({ number, url, state: input.draft ? "draft" : "open" }) as const);
  }

  async pullRequest(cwd: string, number: number): Promise<PullRequestInfo> {
    const result = await this.#run(cwd, ["pr", "view", String(number), "--json", "number,url,state,isDraft"]);
    if (result.code !== 0) throw new GitHubError(lastLine(result.stderr || result.stdout) ?? "Couldn't read the pull request.");
    const parsed = JSON.parse(result.stdout) as { number: number; url: string; state: string; isDraft: boolean };
    const state = parsed.state === "MERGED" ? "merged" : parsed.state === "CLOSED" ? "closed" : parsed.isDraft ? "draft" : "open";
    return { number: parsed.number, url: parsed.url, state };
  }

  async #gh(): Promise<string | undefined> {
    this.#path ??= (async () =>
      findExecutable("gh", { knownLocations: ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"], path: await loginShellPath() }))();
    return this.#path;
  }

  async #run(cwd: string | undefined, args: ReadonlyArray<string>, input?: string) {
    const gh = await this.#gh();
    if (!gh) throw new GitHubError("The GitHub CLI isn't installed.");
    return runCommand(gh, args, {
      ...(cwd === undefined ? {} : { cwd }),
      env: {
        ...(process.env as Record<string, string>),
        PATH: await loginShellPath(),
        GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1",
        NO_COLOR: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
      timeoutMs: 60_000,
      ...(input === undefined ? {} : { input }),
    });
  }
}

function lastLine(text: string): string | undefined {
  return text.trim().split("\n").filter(Boolean).at(-1);
}
