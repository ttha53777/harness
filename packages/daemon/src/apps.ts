import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { runCommand } from "@harness/agent-host";

import type { OpenTarget } from "./api.ts";

interface Known {
  readonly id: string;
  readonly label: string;
  /** App bundles to look for, first found wins. */
  readonly bundles: ReadonlyArray<string>;
}

/** Editors first, then terminals. Finder is always there. */
const KNOWN: ReadonlyArray<Known> = [
  { id: "vscode", label: "VS Code", bundles: ["Visual Studio Code.app"] },
  { id: "cursor", label: "Cursor", bundles: ["Cursor.app"] },
  { id: "windsurf", label: "Windsurf", bundles: ["Windsurf.app"] },
  { id: "zed", label: "Zed", bundles: ["Zed.app", "Zed Preview.app"] },
  { id: "sublime", label: "Sublime Text", bundles: ["Sublime Text.app"] },
  { id: "intellij", label: "IntelliJ IDEA", bundles: ["IntelliJ IDEA.app", "IntelliJ IDEA CE.app"] },
  { id: "webstorm", label: "WebStorm", bundles: ["WebStorm.app"] },
  { id: "xcode", label: "Xcode", bundles: ["Xcode.app"] },
  { id: "ghostty", label: "Ghostty", bundles: ["Ghostty.app"] },
  { id: "iterm", label: "iTerm", bundles: ["iTerm.app"] },
  { id: "warp", label: "Warp", bundles: ["Warp.app"] },
  { id: "terminal", label: "Terminal", bundles: ["Utilities/Terminal.app"] },
];

const DIRS = ["/Applications", join(homedir(), "Applications"), "/System/Applications"];

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Finds the apps installed on this Mac that can open a folder. */
export async function findOpenTargets(): Promise<Array<OpenTarget & { readonly path?: string }>> {
  const found: Array<OpenTarget & { readonly path?: string }> = [];
  for (const app of KNOWN) {
    for (const bundle of app.bundles) {
      const path = (await Promise.all(DIRS.map(async (dir) => ((await exists(join(dir, bundle))) ? join(dir, bundle) : undefined)))).find(Boolean);
      if (path) {
        found.push({ id: app.id, label: app.label, path });
        break;
      }
    }
  }
  found.push({ id: "finder", label: "Finder" });
  return found;
}

/** Opens a folder in one of the targets `findOpenTargets` returned. */
export async function openIn(target: OpenTarget & { readonly path?: string }, folder: string): Promise<void> {
  const args = target.path ? ["-a", target.path, folder] : [folder];
  const result = await runCommand("open", args, { timeoutMs: 15_000 });
  if (result.code !== 0) throw new Error(`Couldn't open ${target.label}: ${result.stderr.trim() || "unknown error"}`);
}
