import { randomUUID } from "node:crypto";
import { homedir } from "node:os";

import { runCommand } from "@harness/agent-host";
import type { AgentAuth, AuthMethod, AuthState, TerminalLogin } from "@harness/protocol";

export interface ClaudeAuthOptions {
  /** Resolves the user's own `claude` executable. */
  readonly binaryPath: () => Promise<string>;
  /** Environment for the CLI, already free of stray credentials. */
  readonly env: () => Promise<Record<string, string>>;
}

/**
 * Claude Code's own sign-in methods, all offered. Anthropic's terms allow an
 * end user to sign in to the unmodified Claude Code binary with their own
 * subscription, and don't allow hosts to restrict its built-in methods.
 */
export const CLAUDE_METHODS: ReadonlyArray<AuthMethod> = [
  { id: "claudeai", label: "Claude subscription" },
  { id: "console", label: "Anthropic Console (API billing)" },
];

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
 * or passes on Claude's credentials: the user signs in inside `claude auth
 * login` running in a terminal, pastes any code there, and Harness reads the
 * result from `claude auth status`.
 */
export class ClaudeAuth implements AgentAuth {
  constructor(private readonly options: ClaudeAuthOptions) {}

  async status(): Promise<AuthState> {
    const result = await runCommand(await this.options.binaryPath(), ["auth", "status", "--json"], {
      env: await this.options.env(),
      timeoutMs: 15_000,
    });
    if (result.timedOut) return { kind: "unknown", detail: "Claude Code took too long to report its sign-in status." };
    // `auth status` exits non-zero when signed out but still prints JSON.
    return parseAuthStatus(result.stdout, CLAUDE_METHODS);
  }

  async login(methodId: string): Promise<TerminalLogin> {
    if (!CLAUDE_METHODS.some((method) => method.id === methodId)) {
      throw new Error(`Claude Code has no sign-in method "${methodId}".`);
    }
    return {
      kind: "terminal",
      id: randomUUID(),
      command: {
        file: await this.options.binaryPath(),
        args: ["auth", "login", `--${methodId}`],
        env: await this.options.env(),
        cwd: homedir(),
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
