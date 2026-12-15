import manifest from "./agent-versions.json" with { type: "json" };
import { runCommand } from "./process.ts";

export interface VersionPolicy {
  /** Oldest version Harness is tested against. */
  readonly minimum: string;
  /** Releases known to break Harness, with the reason shown to the user. */
  readonly broken: ReadonlyArray<{ readonly version: string; readonly reason: string }>;
}

export type AgentId = keyof typeof manifest.agents;

export function versionPolicy(agent: AgentId): VersionPolicy {
  return manifest.agents[agent];
}

/** Pulls the first x.y.z out of a `--version` line such as "2.1.347 (Claude Code)". */
export function parseVersion(text: string): string | undefined {
  return text.match(/(\d+)\.(\d+)\.(\d+)/)?.[0];
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}

export type VersionVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export function checkVersion(version: string, policy: VersionPolicy): VersionVerdict {
  if (compareVersions(version, policy.minimum) < 0) {
    return { ok: false, reason: `Version ${version} is older than ${policy.minimum}, the oldest Harness supports.` };
  }
  const broken = policy.broken.find((entry) => entry.version === version);
  if (broken) return { ok: false, reason: broken.reason };
  return { ok: true };
}

/** Runs `<path> --version` and parses the result. */
export async function probeVersion(
  path: string,
  env?: Record<string, string>,
): Promise<string | undefined> {
  const result = await runCommand(path, ["--version"], {
    timeoutMs: 10_000,
    ...(env === undefined ? {} : { env }),
  });
  if (result.code !== 0) return undefined;
  return parseVersion(result.stdout) ?? parseVersion(result.stderr);
}
