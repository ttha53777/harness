import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

/**
 * Credentials an agent may pick up from the user's shell. They are removed from
 * every agent's environment unless the agent's configuration sets them on
 * purpose, so a stray key never silently replaces the agent's own sign-in.
 */
export const AMBIENT_CREDENTIAL_VARS: ReadonlyArray<string> = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
];

/** Variables from Harness's own runtime that must not leak into an agent. */
const HOST_RUNTIME_VARS: ReadonlyArray<string> = ["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_CHANNEL_FD"];

export interface AgentEnvironmentOptions {
  /** Variables the agent instance was configured with; these win and survive stripping. */
  readonly configured?: Readonly<Record<string, string>>;
  /** Replaces PATH, e.g. with the user's login-shell PATH. */
  readonly path?: string;
}

export function agentEnvironment(
  base: NodeJS.ProcessEnv,
  options: AgentEnvironmentOptions = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (AMBIENT_CREDENTIAL_VARS.includes(key) || HOST_RUNTIME_VARS.includes(key)) continue;
    env[key] = value;
  }
  if (options.path !== undefined) env.PATH = options.path;
  return { ...env, ...options.configured };
}

export interface CommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface RunCommandOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly input?: string;
}

/** Runs a short command to completion. Never throws for a non-zero exit. */
export function runCommand(
  command: string,
  args: ReadonlyArray<string>,
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawnGroup(command, args, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            void killGroup(child);
          }, options.timeoutMs);
    child.once("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
    else child.stdin?.end();
  });
}

/**
 * Spawns a process as the leader of its own process group (POSIX), so that
 * `killGroup` ends it together with everything it started.
 */
export function spawnGroup(
  command: string,
  args: ReadonlyArray<string>,
  options: Omit<SpawnOptions, "detached" | "stdio"> & { readonly stdio?: SpawnOptions["stdio"] } = {},
): ChildProcess {
  return spawn(command, [...args], {
    ...options,
    stdio: options.stdio ?? ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
    } else {
      process.kill(-child.pid, signal);
    }
  } catch {
    // Already gone.
  }
}

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Ends a process group: SIGTERM, then SIGKILL after `graceMs`. Resolves once the
 * leader has exited. The group gets SIGKILL either way, so children that
 * outlive the leader are ended too.
 */
export async function killGroup(child: ChildProcess, graceMs = 2_000): Promise<void> {
  if (child.pid === undefined) return;
  const done = exited(child)
    ? Promise.resolve()
    : new Promise<void>((resolve) => child.once("exit", () => resolve()));
  signalGroup(child, "SIGTERM");
  const timer = setTimeout(() => signalGroup(child, "SIGKILL"), graceMs);
  await done;
  clearTimeout(timer);
  signalGroup(child, "SIGKILL");
}

/**
 * Keeps the last `limit` characters of a stream. Agent stderr can hold private
 * text, so it is kept for logs and diagnosis, never shown to the user verbatim.
 */
export class TextTail {
  #text = "";
  constructor(private readonly limit = 8_192) {}
  append(chunk: string): void {
    this.#text = (this.#text + chunk).slice(-this.limit);
  }
  get text(): string {
    return this.#text;
  }
}
