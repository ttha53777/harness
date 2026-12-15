import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { killGroup, runCommand, spawnGroup, TextTail } from "@harness/agent-host";
import type { AgentAuth, AuthMethod, AuthState, LoginFlow } from "@harness/protocol";

export interface ClaudeAuthOptions {
  /** Resolves the user's own `claude` executable. */
  readonly binaryPath: () => Promise<string>;
  /** Environment for the CLI, already free of stray credentials. */
  readonly env: () => Promise<Record<string, string>>;
  /**
   * Offer sign-in with a Claude subscription. Anthropic does not allow
   * third-party products to offer claude.ai login unless it has approved them,
   * so this stays off until it has.
   */
  readonly subscriptionSignIn?: boolean;
}

const CONSOLE: AuthMethod = { id: "console", label: "Anthropic Console (API billing)" };
const SUBSCRIPTION: AuthMethod = { id: "claudeai", label: "Claude subscription", requiresVendorApproval: true };

/** The parts of `claude auth status --json` Harness reads. */
export function parseAuthStatus(stdout: string, methods: ReadonlyArray<AuthMethod>): AuthState {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return { kind: "unknown", detail: "Claude Code returned an unreadable sign-in status." };
  }
  if (typeof data !== "object" || data === null) {
    return { kind: "unknown", detail: "Claude Code returned an unreadable sign-in status." };
  }
  const status = data as Record<string, unknown>;
  if (status.loggedIn !== true) return { kind: "signed-out", methods };
  const method = typeof status.authMethod === "string" ? status.authMethod : "unknown";
  return {
    kind: "signed-in",
    method,
    ...(typeof status.email === "string" ? { account: status.email } : {}),
    ...(typeof status.subscriptionType === "string" ? { plan: status.subscriptionType } : {}),
  };
}

/**
 * Sign-in through the unmodified Claude Code CLI. Harness never reads, stores
 * or sends Claude's credentials: it starts `claude auth login`, relays the URL
 * the CLI prints and the one-time code the user pastes, and reads the result
 * from `claude auth status`.
 */
export class ClaudeAuth implements AgentAuth {
  constructor(private readonly options: ClaudeAuthOptions) {}

  get methods(): ReadonlyArray<AuthMethod> {
    return this.options.subscriptionSignIn ? [CONSOLE, SUBSCRIPTION] : [CONSOLE];
  }

  async status(): Promise<AuthState> {
    const result = await runCommand(await this.options.binaryPath(), ["auth", "status", "--json"], {
      env: await this.options.env(),
      timeoutMs: 15_000,
    });
    if (result.timedOut) return { kind: "unknown", detail: "Claude Code took too long to report its sign-in status." };
    // `auth status` exits non-zero when signed out but still prints JSON.
    return parseAuthStatus(result.stdout, this.methods);
  }

  async login(methodId: string): Promise<LoginFlow> {
    const method = this.methods.find((m) => m.id === methodId);
    if (!method) throw new Error(`Sign-in method "${methodId}" is not available.`);

    // Run in an empty folder so the CLI picks up no project settings.
    const directory = await mkdtemp(join(tmpdir(), "harness-claude-login-"));
    const child = spawnGroup(await this.options.binaryPath(), ["auth", "login", `--${methodId}`], {
      cwd: directory,
      env: await this.options.env(),
    });
    const output = new TextTail(16_384);
    let resolveUrl: (url: string | undefined) => void = () => {};
    const url = new Promise<string | undefined>((resolve) => (resolveUrl = resolve));
    const onData = (chunk: string) => {
      output.append(chunk);
      const match = output.text.match(/https:\/\/\S+/);
      if (match) resolveUrl(match[0]);
    };
    child.stdout?.setEncoding("utf8").on("data", onData);
    child.stderr?.setEncoding("utf8").on("data", onData);

    const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
    const done = exited.then(async () => {
      resolveUrl(undefined);
      await rm(directory, { recursive: true, force: true });
      return this.status();
    });

    return {
      id: randomUUID(),
      url,
      userCode: Promise.resolve(undefined),
      acceptsCode: true,
      submitCode: async (code: string) => {
        child.stdin?.write(`${code.trim()}\n`);
      },
      done,
      cancel: async () => {
        await killGroup(child);
        await exited;
      },
    };
  }

  async logout(): Promise<AuthState> {
    await runCommand(await this.options.binaryPath(), ["auth", "logout"], {
      env: await this.options.env(),
      timeoutMs: 15_000,
    });
    return this.status();
  }
}
