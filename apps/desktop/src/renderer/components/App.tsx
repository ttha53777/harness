import type { AgentView, SessionView } from "@harness/daemon";
import { Copy, Folder, FolderOpen, PanelRight, SquareTerminal } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { attempt, loadTranscript, projectSessions, select, toast, toggleTerminal, togglePanel, useStore } from "../lib/store.ts";
import { daemon } from "../lib/daemon.ts";
import { openRepository, stopSession } from "./actions.ts";
import { AgentList, AgentsDialog, LoginDialog } from "./Agents.tsx";
import { CommandBar } from "./CommandBar.tsx";
import { CompareScreen } from "./Compare.tsx";
import { InstructionsDialog } from "./Instructions.tsx";
import { PrChip } from "./PullRequest.tsx";
import { NewSessionComposer, SessionComposer } from "./Composer.tsx";
import { ContextPanel } from "./ContextPanel.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { closeShell, TerminalPanel } from "./Terminal.tsx";
import { Transcript, useApprovalKeys } from "./Transcript.tsx";
import { Button, cx, DiffCount, Hint, HintProvider, IconButton, Kbd, Menu, MENU_ITEM, POPOVER, STATUS_LABEL, StatusDot } from "./ui.tsx";

export function App() {
  const loaded = useStore((s) => s.loaded);
  const git = useStore((s) => s.git);
  const projects = useStore((s) => s.projects);
  const selection = useStore((s) => s.selection);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const instructionsFor = useStore((s) => s.instructionsFor);
  useGlobalKeys();

  let body: React.ReactNode;
  if (!loaded) body = <Starting />;
  else if (git && !git.supported) body = <GitMissing version={git.version} />;
  else if (projects.length === 0) body = <Welcome />;
  else
    body = (
      <div className="flex h-full">
        <Sidebar onAgents={() => setAgentsOpen(true)} />
        <main className="flex min-w-0 flex-1">
          {selection?.kind === "session" ? (
            <SessionScreen sessionId={selection.id} />
          ) : selection?.kind === "group" ? (
            <CompareScreen groupId={selection.id} />
          ) : (
            <NewSessionScreen {...(selection?.kind === "new" && selection.projectId ? { projectId: selection.projectId } : {})} />
          )}
        </main>
      </div>
    );

  return (
    <HintProvider>
      {body}
      <AgentsDialog open={agentsOpen} onOpenChange={setAgentsOpen} />
      <CommandBar onAgents={() => setAgentsOpen(true)} />
      {instructionsFor && <InstructionsDialog projectId={instructionsFor} onClose={() => useStore.setState({ instructionsFor: null })} />}
      <Toasts />
    </HintProvider>
  );
}

// ---------------------------------------------------------------------------

function Starting() {
  return (
    <div className="drag flex h-full items-center justify-center">
      <span className="shimmer text-[13px]">Starting Harness</span>
    </div>
  );
}

function GitMissing({ version }: { readonly version: string | null }) {
  return (
    <Centered>
      <h1 className="text-[20px] font-semibold">Harness needs git</h1>
      <p className="mt-2 text-[14px] text-ink2">
        {version
          ? `This Mac has git ${version}. Harness needs 2.38 or newer to keep each agent on its own branch.`
          : "Harness keeps each agent on its own git branch, and git isn't installed on this Mac."}
      </p>
      <p className="mt-3 text-[14px] text-ink2">
        Install it with <code className="rounded bg-sunk px-1 font-mono text-[13px]">xcode-select --install</code> or Homebrew, then reopen Harness.
      </p>
    </Centered>
  );
}

function Centered({ children }: { readonly children: React.ReactNode }) {
  return (
    <div className="flex h-full flex-col">
      <div className="drag h-[52px] shrink-0" />
      <div className="flex min-h-0 flex-1 items-start justify-center overflow-y-auto pb-16 pt-[12vh]">
        <div className="w-[520px] max-w-[calc(100%-48px)]">{children}</div>
      </div>
    </div>
  );
}

function Welcome() {
  const [login, setLogin] = useState<{ agent: AgentView; methodId: string } | null>(null);
  return (
    <Centered>
      <div className="rise">
        <p className="text-[12px] font-medium uppercase tracking-[0.08em] text-ink3">Harness</p>
        <h1 className="mt-3 text-[22px] font-semibold tracking-[-0.01em]">Open a repository</h1>
        <p className="mt-2 text-[14px] leading-[1.6] text-ink2">
          Each agent works in its own git worktree, so your checkout stays untouched until you land something.
        </p>
        <Button variant="primary" className="mt-5 h-8 px-3.5" onClick={() => void openRepository()}>
          Open repository <Kbd className="text-bg/60">⌘O</Kbd>
        </Button>

        <h2 className="mt-12 text-[12px] font-medium text-ink3">Agents on this Mac</h2>
        <div className="mt-1">
          <AgentList onSignIn={(agent, methodId) => setLogin({ agent, methodId })} />
        </div>
        <p className="mt-2 text-[12px] leading-[1.55] text-ink3">
          Harness drives the agents you already have. Each one signs in with its own login, and Harness never sees your credentials.
        </p>
      </div>
      {login && <LoginDialog agent={login.agent} methodId={login.methodId} onClose={() => setLogin(null)} />}
    </Centered>
  );
}

function NewSessionScreen({ projectId }: { readonly projectId?: string }) {
  const hasProjects = useStore((s) => s.projects.length > 0);
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="drag h-[52px] shrink-0" />
      <div className="flex min-h-0 flex-1 items-start justify-center overflow-y-auto pt-[14vh]">
        <div className="rise w-[680px] max-w-[calc(100%-64px)]">
          <h1 className="mb-1 text-[20px] font-semibold tracking-[-0.01em]">New session</h1>
          <p className="mb-5 text-[13.5px] text-ink2">
            {hasProjects
              ? "Each session works in one repository, on a branch of its own, so your checkout stays as it is."
              : "Open a repository to start."}
          </p>
          <NewSessionComposer {...(projectId ? { projectId } : {})} />
          <p className="mt-3 text-[12px] text-ink3">
            <Kbd>↵</Kbd> to start · <Kbd>⇧↵</Kbd> for a new line
          </p>
        </div>
      </div>
    </div>
  );
}

function SessionScreen({ sessionId }: { readonly sessionId: string }) {
  const session = useStore((s) => s.sessions[sessionId]);
  const transcript = useStore((s) => s.transcripts[sessionId]);
  const panelOpen = useStore((s) => s.panelOpen);
  const terminalOpen = useStore((s) => s.terminalOpen[sessionId] ?? false);
  const [wide, setWide] = useState(false);
  useApprovalKeys(session, transcript);

  // A landed or discarded session's worktree is gone, and its shell with it.
  const outcome = session?.outcome;
  useEffect(() => {
    if (outcome) {
      closeShell(sessionId);
      toggleTerminal(sessionId, false);
    }
  }, [outcome, sessionId]);

  useEffect(() => {
    if (session && !transcript) void loadTranscript(sessionId);
  }, [sessionId, session, transcript]);

  // An open pull request may have been merged or closed on GitHub: look when the session is opened or the window comes back.
  const prOpen = session?.pr && (session.pr.state === "open" || session.pr.state === "draft") && !session.outcome;
  useEffect(() => {
    if (!prOpen) return;
    const refresh = () => void daemon.request("sessions.refreshPr", { sessionId }).catch(() => undefined);
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [prOpen, sessionId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "r" && event.metaKey) {
        event.preventDefault();
        togglePanel(true);
        setWide((value) => !value);
      }
      if (event.key === "j" && event.metaKey && !useStore.getState().sessions[sessionId]?.outcome) {
        event.preventDefault();
        toggleTerminal(sessionId);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sessionId]);

  // A session that finishes with changes opens straight on its review.
  const status = session?.status;
  useEffect(() => {
    if (status === "ready") {
      togglePanel(true);
      useStore.setState({ panelTab: "changes" });
    }
  }, [status]);

  if (!session) return null;
  return (
    <>
      <div className="flex min-w-0 flex-1 flex-col">
        <SessionHeader session={session} />
        {transcript ? <Transcript session={session} data={transcript} /> : <div className="flex-1" />}
        <SessionComposer session={session} />
        {terminalOpen && !session.outcome && <TerminalPanel session={session} />}
      </div>
      {panelOpen && <ContextPanel session={session} transcript={transcript} wide={wide} onWide={setWide} />}
    </>
  );
}

function SessionHeader({ session }: { readonly session: SessionView }) {
  const panelOpen = useStore((s) => s.panelOpen);
  const agent = useStore((s) => s.agents.find((candidate) => candidate.id === session.provider));
  const project = useStore((s) => s.projects.find((candidate) => candidate.id === session.projectId));
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(session.title);
  useEffect(() => setTitle(session.title), [session.title]);

  const rename = () => {
    setEditing(false);
    const value = title.trim();
    if (value && value !== session.title) void daemon.request("sessions.rename", { sessionId: session.id, title: value }).catch(() => setTitle(session.title));
    else setTitle(session.title);
  };

  return (
    <header className="drag @container flex h-[52px] shrink-0 items-center gap-3 border-b border-line px-5">
      <StatusDot status={session.status} />
      <div className="flex min-w-0 flex-1 items-baseline gap-3 overflow-hidden">
        {editing ? (
          <input
            autoFocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onBlur={rename}
            onKeyDown={(event) => {
              if (event.key === "Enter") rename();
              if (event.key === "Escape") {
                setTitle(session.title);
                setEditing(false);
              }
            }}
            className="no-drag selectable min-w-0 flex-1 rounded bg-sunk px-1 text-[14px] font-semibold outline-none"
          />
        ) : (
          <h1 onDoubleClick={() => setEditing(true)} className="no-drag min-w-[80px] truncate text-[14px] font-semibold" title="Double-click to rename">
            {session.title}
          </h1>
        )}
        {project && (
          <span
            className="hidden max-w-[45%] shrink-0 items-center gap-1.5 self-center rounded-ctl border border-line bg-sunk px-1.5 py-0.5 text-[12px] font-medium @xl:inline-flex"
            title={session.branch ? `${session.branch}${session.baseBranch ? ` ← ${session.baseBranch}` : ""}` : project.path}
          >
            <Folder size={12} strokeWidth={2} className="shrink-0 text-ink3" />
            <span className="min-w-0 shrink truncate">{project.name}</span>
            {session.branch && <span className="hidden min-w-0 truncate font-mono text-[11px] font-normal text-ink3 @3xl:inline">{session.branch}</span>}
          </span>
        )}
      </div>
      <PrChip session={session} className="hidden @md:inline-flex" />
      <span className="hidden shrink-0 text-[12px] text-ink3 @lg:inline">
        {session.outcome === "discarded" ? "Discarded" : STATUS_LABEL[session.status]}
        <span className="hidden @2xl:inline"> · {agent?.label ?? session.provider}</span>
      </span>
      {!session.outcome && (
        <>
          <OpenInMenu session={session} />
          <IconButton label="Terminal (⌘J)" className="no-drag" onClick={() => toggleTerminal(session.id)}>
            <SquareTerminal size={15} strokeWidth={1.75} />
          </IconButton>
        </>
      )}
      <Hint label={panelOpen ? "Hide changes (⌘\\)" : "Show changes (⌘\\)"}>
        <button
          onClick={() => togglePanel()}
          className={cx(
            "no-drag flex h-7 items-center gap-2 rounded-ctl px-2 text-[12px] text-ink2 hover:bg-hover hover:text-ink",
            panelOpen && "text-ink",
          )}
        >
          {!panelOpen && session.diff && session.diff.files > 0 && <DiffCount added={session.diff.added} removed={session.diff.removed} />}
          <PanelRight size={15} strokeWidth={1.75} />
        </button>
      </Hint>
    </header>
  );
}

/** Opens the session's worktree in an editor, terminal app or Finder. */
function OpenInMenu({ session }: { readonly session: SessionView }) {
  const targets = useStore((s) => s.openTargets);
  return (
    <Menu.Root>
      <Hint label="Open in…">
        <Menu.Trigger
          aria-label="Open in"
          className="no-drag flex size-7 items-center justify-center rounded-ctl text-ink2 outline-none hover:bg-hover hover:text-ink data-[state=open]:bg-hover"
        >
          <FolderOpen size={15} strokeWidth={1.75} />
        </Menu.Trigger>
      </Hint>
      <Menu.Portal>
        <Menu.Content align="end" sideOffset={6} className={POPOVER}>
          {targets.map((target) => (
            <Menu.Item
              key={target.id}
              className={MENU_ITEM}
              onSelect={() => void attempt(daemon.request("sessions.openIn", { sessionId: session.id, target: target.id }))}
            >
              <span className="w-4" />
              Open in {target.label}
            </Menu.Item>
          ))}
          <Menu.Separator className="my-1 h-px bg-line" />
          <Menu.Item
            className={MENU_ITEM}
            onSelect={() => void navigator.clipboard.writeText(session.cwd).then(() => toast("Copied the worktree's path."))}
          >
            <Copy size={13} className="mt-[3px] w-4 text-ink3" />
            Copy path
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

// ---------------------------------------------------------------------------

function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="pointer-events-none fixed bottom-5 right-5 z-[60] flex flex-col items-end gap-2" role="status" aria-live="polite">
      {toasts.map((item) => (
        <div
          key={item.id}
          className="rise pointer-events-auto flex max-w-[560px] items-start gap-2 rounded-pop border border-line bg-raised px-3.5 py-2.5 text-[13px] shadow-pop"
        >
          {item.tone === "error" && <span className="mt-[5px] size-2 shrink-0 rounded-full bg-bad" />}
          <span className="selectable">{item.message}</span>
        </div>
      ))}
    </div>
  );
}

/** ⌘N, ⌘O, ⌘K, ⌘\, ⌘1–9 and Esc to stop. */
function useGlobalKeys() {
  const sessions = useStore((s) => s.sessions);
  const projects = useStore((s) => s.projects);
  const ordered = useMemo(
    () => projects.flatMap((project) => projectSessions(sessions, project.id).filter((session) => session.status !== "landed")),
    [projects, sessions],
  );
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { selection } = useStore.getState();
      if (event.metaKey && !event.shiftKey && !event.altKey) {
        if (event.key === "n") {
          const projectId =
            selection?.kind === "session"
              ? sessions[selection.id]?.projectId
              : selection?.kind === "group"
                ? Object.values(sessions).find((session) => session.groupId === selection.id)?.projectId
                : undefined;
          select(projectId ? { kind: "new", projectId } : { kind: "new" });
        }
        else if (event.key === "o") void openRepository();
        else if (event.key === "k") useStore.setState((s) => ({ commandBarOpen: !s.commandBarOpen }));
        else if (event.key === "\\") togglePanel();
        else if (/^[1-9]$/.test(event.key)) {
          const target = ordered[Number(event.key) - 1];
          if (target) select({ kind: "session", id: target.id });
          else return;
        } else return;
        event.preventDefault();
        return;
      }
      if (event.key === "Escape" && !event.defaultPrevented && selection?.kind === "session") {
        if (document.querySelector("[role=dialog]")) return;
        if ((event.target as HTMLElement | null)?.closest(".xterm")) return;
        const session = sessions[selection.id];
        if (session?.status === "working") {
          event.preventDefault();
          stopSession(session.id);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [ordered, sessions]);
}
