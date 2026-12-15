import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

import { runCommand } from "./process.ts";

/**
 * Apps launched from the Finder or the Dock don't inherit the user's shell PATH,
 * so agents installed by Homebrew, npm or their own installers are invisible.
 * Ask the user's login shell once, and fall back to the current PATH.
 */
let loginPathPromise: Promise<string> | undefined;

export function loginShellPath(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  loginPathPromise ??= (async () => {
    const current = env.PATH ?? "";
    if (process.platform === "win32") return current;
    const shell = env.SHELL || "/bin/zsh";
    const marker = "__HARNESS_PATH__";
    try {
      const result = await runCommand(shell, ["-ilc", `printf '${marker}%s${marker}' "$PATH"`], {
        timeoutMs: 5_000,
        env: { HOME: env.HOME ?? homedir(), USER: env.USER ?? "", SHELL: shell, TERM: "dumb" },
      });
      const match = result.stdout.match(new RegExp(`${marker}(.*)${marker}`));
      const shellPath = match?.[1];
      if (!shellPath) return current;
      return mergePaths(shellPath, current);
    } catch {
      return current;
    }
  })();
  return loginPathPromise;
}

export function mergePaths(...paths: ReadonlyArray<string>): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of paths) {
    for (const entry of path.split(delimiter)) {
      if (entry === "" || seen.has(entry)) continue;
      seen.add(entry);
      out.push(entry);
    }
  }
  return out.join(delimiter);
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface FindExecutableOptions {
  /** A path the user configured. When set, it is the only candidate. */
  readonly override?: string;
  /** PATH to search. Defaults to the login-shell PATH. */
  readonly path?: string;
  /** Known install locations checked after PATH, relative to home when not absolute. */
  readonly knownLocations?: ReadonlyArray<string>;
}

/** Finds an executable by name. Returns its path, or undefined. */
export async function findExecutable(
  name: string,
  options: FindExecutableOptions = {},
): Promise<string | undefined> {
  if (options.override !== undefined) {
    return (await isExecutable(options.override)) ? options.override : undefined;
  }
  const searchPath = options.path ?? (await loginShellPath());
  const names = process.platform === "win32" ? [`${name}.exe`, `${name}.cmd`, name] : [name];
  for (const dir of searchPath.split(delimiter)) {
    if (dir === "") continue;
    for (const candidate of names) {
      const full = join(dir, candidate);
      if (await isExecutable(full)) return full;
    }
  }
  for (const location of options.knownLocations ?? []) {
    const full = isAbsolute(location) ? location : join(homedir(), location);
    if (await isExecutable(full)) return full;
  }
  return undefined;
}
