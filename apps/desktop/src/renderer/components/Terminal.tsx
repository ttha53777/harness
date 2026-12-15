import type { SessionView } from "@harness/daemon";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { daemon } from "../lib/daemon.ts";
import { onTerminal, toggleTerminal, useStore } from "../lib/store.ts";
import { IconButton } from "./ui.tsx";

/** xterm colours from the design tokens, which are light-dark() pairs resolved through a probe. */
export function terminalTheme() {
  const probe = document.createElement("span");
  document.body.append(probe);
  const resolve = (variable: string) => {
    probe.style.color = `var(${variable})`;
    return getComputedStyle(probe).color;
  };
  const theme = {
    background: resolve("--sunk"),
    foreground: resolve("--ink"),
    cursor: resolve("--ink"),
    selectionBackground: "rgba(91, 140, 255, 0.3)",
  };
  probe.remove();
  return theme;
}

interface Shell {
  readonly term: Terminal;
  readonly fit: FitAddon;
  readonly element: HTMLDivElement;
  terminalId?: string;
  exited: boolean;
  readonly dispose: () => void;
}

/**
 * One shell per session, kept while Harness runs so switching sessions or
 * hiding the panel doesn't end it. Output keeps arriving while it's hidden.
 */
const shells = new Map<string, Shell>();

function shellFor(session: SessionView, onExit: () => void): Shell {
  const existing = shells.get(session.id);
  if (existing && !existing.exited) return existing;
  existing?.dispose();
  const element = document.createElement("div");
  element.className = "h-full w-full";
  const term = new Terminal({
    fontFamily: "Geist Mono, ui-monospace, Menlo, monospace",
    fontSize: 12.5,
    lineHeight: 1.25,
    cursorBlink: true,
    theme: terminalTheme(),
    scrollback: 5000,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(element);
  const shell: Shell = {
    term,
    fit,
    element,
    exited: false,
    dispose: () => {
      off();
      input.dispose();
      if (shell.terminalId && !shell.exited) void daemon.request("terminal.close", { id: shell.terminalId }).catch(() => undefined);
      term.dispose();
      shells.delete(session.id);
    },
  };
  const off = onTerminal((event) => {
    if (event.id !== shell.terminalId) return;
    if (event.type === "terminal.output") term.write(event.data);
    else {
      shell.exited = true;
      term.write("\r\n\x1b[2m[Shell exited. Close and reopen the panel for a new one.]\x1b[0m\r\n");
      onExit();
    }
  });
  const input = term.onData((data) => {
    if (shell.terminalId) void daemon.request("terminal.write", { id: shell.terminalId, data }).catch(() => undefined);
  });
  shells.set(session.id, shell);
  void daemon.request("terminal.open", { sessionId: session.id, cols: Math.max(term.cols, 10), rows: Math.max(term.rows, 4) }).then(
    (result) => {
      shell.terminalId = result.terminalId;
      void daemon.request("terminal.resize", { id: result.terminalId, cols: term.cols, rows: term.rows }).catch(() => undefined);
    },
    (error: Error) => term.write(`\x1b[31m${error.message}\x1b[0m\r\n`),
  );
  return shell;
}

/** Closes a session's shell, as when it lands or is discarded. */
export function closeShell(sessionId: string): void {
  shells.get(sessionId)?.dispose();
}

/** A terminal in the session's worktree, under the transcript. ⌘J toggles it. */
export function TerminalPanel({ session }: { readonly session: SessionView }) {
  const host = useRef<HTMLDivElement>(null);
  const [, setVersion] = useState(0);
  const theme = useStore((s) => s.theme);

  useEffect(() => {
    const container = host.current;
    if (!container) return;
    const shell = shellFor(session, () => setVersion((v) => v + 1));
    container.append(shell.element);
    const resize = () => {
      if (container.clientWidth === 0) return;
      shell.fit.fit();
      if (shell.terminalId) void daemon.request("terminal.resize", { id: shell.terminalId, cols: shell.term.cols, rows: shell.term.rows }).catch(() => undefined);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    requestAnimationFrame(() => {
      resize();
      shell.term.focus();
    });
    return () => {
      observer.disconnect();
      shell.element.remove();
    };
  }, [session.id]);

  useEffect(() => {
    const shell = shells.get(session.id);
    if (shell) shell.term.options.theme = terminalTheme();
  }, [theme, session.id]);

  return (
    <div className="flex h-[300px] shrink-0 flex-col border-t border-line bg-sunk">
      <div className="flex h-8 shrink-0 items-center gap-2 px-3">
        <span className="text-[12px] font-medium text-ink2">Terminal</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink3">{session.branch ?? session.cwd}</span>
        <IconButton label="Hide terminal (⌘J)" onClick={() => toggleTerminal(session.id, false)}>
          <X size={14} />
        </IconButton>
      </div>
      <div ref={host} className="min-h-0 flex-1 overflow-hidden px-3 pb-2" />
    </div>
  );
}
