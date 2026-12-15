import type { InstallState } from "@harness/protocol";

import { findExecutable } from "./executables.ts";
import { checkVersion, probeVersion, versionPolicy, type AgentId } from "./versions.ts";

export interface ResolveInstallOptions {
  readonly agent: AgentId;
  /** Executable name looked up on PATH. */
  readonly executable: string;
  readonly override?: string;
  readonly knownLocations?: ReadonlyArray<string>;
  /** What the user should do when the agent is missing. */
  readonly installHint: string;
  readonly env?: Record<string, string>;
  readonly path?: string;
}

/** Finds an agent's executable and checks its version. Passive: runs only `--version`. */
export async function resolveInstall(options: ResolveInstallOptions): Promise<InstallState> {
  const path = await findExecutable(options.executable, {
    ...(options.override === undefined ? {} : { override: options.override }),
    ...(options.knownLocations === undefined ? {} : { knownLocations: options.knownLocations }),
    ...(options.path === undefined ? {} : { path: options.path }),
  });
  if (path === undefined) return { kind: "not-installed", installHint: options.installHint };

  const version = await probeVersion(path, options.env).catch(() => undefined);
  const policy = versionPolicy(options.agent);
  if (version === undefined) {
    return {
      kind: "unsupported-version",
      path,
      version: "unknown",
      minimum: policy.minimum,
      detail: `Couldn't read the version of ${path}.`,
    };
  }
  const verdict = checkVersion(version, policy);
  if (!verdict.ok) {
    return { kind: "unsupported-version", path, version, minimum: policy.minimum, detail: verdict.reason };
  }
  return { kind: "installed", path, version };
}
