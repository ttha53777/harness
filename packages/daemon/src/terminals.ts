import { randomUUID } from "node:crypto";
import { chmod, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import type { IPty } from "node-pty";

export interface TerminalCommand {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
}

type TerminalListener = (event: { type: "output"; id: string; data: string } | { type: "exit"; id: string; code: number }) => void;

/**
 * Pseudo-terminals the user types into, such as an agent's own sign-in.
 * What the user types goes straight to the program; Harness only relays bytes
 * between the PTY and the terminal view and never parses or keeps them.
 */
export class Terminals {
  readonly #ptys = new Map<string, IPty>();
  readonly #listeners = new Set<TerminalListener>();

  subscribe(listener: TerminalListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async open(command: TerminalCommand, size = { cols: 80, rows: 24 }): Promise<string> {
    const pty = await loadPty();
    const id = randomUUID();
    const term = pty.spawn(command.file, [...command.args], {
      name: "xterm-256color",
      cols: size.cols,
      rows: size.rows,
      env: { ...command.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
      ...(command.cwd ? { cwd: command.cwd } : {}),
    });
    this.#ptys.set(id, term);
    term.onData((data) => this.#emit({ type: "output", id, data }));
    term.onExit(({ exitCode }) => {
      this.#ptys.delete(id);
      this.#emit({ type: "exit", id, code: exitCode });
    });
    return id;
  }

  write(id: string, data: string): void {
    this.#ptys.get(id)?.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    if (cols > 0 && rows > 0) this.#ptys.get(id)?.resize(cols, rows);
  }

  close(id: string): void {
    this.#ptys.get(id)?.kill();
  }

  closeAll(): void {
    for (const term of this.#ptys.values()) term.kill();
  }

  #emit(event: Parameters<TerminalListener>[0]): void {
    for (const listener of this.#listeners) listener(event);
  }
}

let loaded: Promise<typeof import("node-pty")> | undefined;

/** Loads node-pty on first use, so code that never opens a terminal never loads a native module. */
function loadPty(): Promise<typeof import("node-pty")> {
  loaded ??= (async () => {
    const module = await import("node-pty");
    // node-pty's macOS prebuild ships spawn-helper without its execute bit.
    try {
      const require = createRequire(import.meta.url);
      const root = dirname(require.resolve("node-pty/package.json"));
      const helper = join(root, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper");
      const info = await stat(helper);
      if ((info.mode & 0o111) === 0) await chmod(helper, 0o755);
    } catch {
      // Not a prebuild layout; nothing to fix.
    }
    return module;
  })();
  return loaded;
}
