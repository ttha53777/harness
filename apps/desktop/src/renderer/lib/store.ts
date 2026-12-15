import type {
  AgentView,
  AppState,
  OpenTarget,
  DaemonEvent,
  ProjectView,
  SessionDetail,
  SessionView,
  TurnView,
} from "@harness/daemon";
import type { AgentEvent, AgentRequest, AuthState, PlanStep, RuntimeMode, TurnItem } from "@harness/protocol";
import { create } from "zustand";

import { daemon, DaemonError } from "./daemon.ts";

export type Theme = "system" | "light" | "dark";
export type Selection =
  | { readonly kind: "session"; readonly id: string }
  /** Attempts at one task, side by side. */
  | { readonly kind: "group"; readonly id: string }
  | { readonly kind: "new"; readonly projectId?: string }
  | null;

export interface Transcript {
  readonly turns: TurnView[];
  /** Items in the order they first appeared. */
  readonly items: TurnItem[];
  readonly requests: Record<string, AgentRequest>;
  readonly plans: Record<string, ReadonlyArray<PlanStep>>;
}

/** A note on one line of a session's diff, waiting to be sent to its agent. */
export interface ReviewComment {
  readonly id: string;
  readonly path: string;
  /** The line's number on its side: the new file for added and unchanged lines, the old file for removed ones. */
  readonly line: number;
  readonly side: "new" | "old";
  /** The line's text, so the agent knows which line even if numbers shift. */
  readonly quote: string;
  readonly text: string;
}

export interface Toast {
  readonly id: number;
  readonly message: string;
  readonly tone: "info" | "error";
}

interface State {
  readonly connected: boolean;
  readonly loaded: boolean;
  readonly git: AppState["git"] | null;
  readonly agents: AgentView[];
  readonly projects: ProjectView[];
  readonly sessions: Record<string, SessionView>;
  readonly transcripts: Record<string, Transcript>;
  readonly selection: Selection;
  readonly panelOpen: boolean;
  readonly panelTab: "changes" | "plan";
  /** The file the changes panel should show, when something asked for one. */
  readonly changesFile: string | null;
  readonly commandBarOpen: boolean;
  readonly theme: Theme;
  readonly defaultMode: RuntimeMode;
  readonly defaultAgent: string | null;
  /** Bumped when a session's diff may have moved, so the changes panel refetches. */
  readonly changesVersion: Record<string, number>;
  readonly toasts: Toast[];
  readonly loginResults: Record<string, AuthState>;
  readonly openTargets: OpenTarget[];
  /** Review comments by session, kept until sent. */
  readonly comments: Record<string, ReviewComment[]>;
  /** Whether each session's terminal panel is showing. */
  readonly terminalOpen: Record<string, boolean>;
  /** The repository new sessions start in unless another is picked. */
  readonly lastProject: string | null;
  /** Repositories folded away in the sidebar. */
  readonly collapsed: string[];
  /** The repository whose agent instructions are being edited. */
  readonly instructionsFor: string | null;
}

const saved = <T,>(key: string, fallback: T): T => {
  try {
    const value = localStorage.getItem(`harness.${key}`);
    return value === null ? fallback : (JSON.parse(value) as T);
  } catch {
    return fallback;
  }
};
export const persist = (key: string, value: unknown) => localStorage.setItem(`harness.${key}`, JSON.stringify(value));

export const useStore = create<State>(() => ({
  connected: false,
  loaded: false,
  git: null,
  agents: [],
  projects: [],
  sessions: {},
  transcripts: {},
  selection: saved<Selection>("selection", null),
  panelOpen: saved("panelOpen", true),
  panelTab: "changes",
  changesFile: null,
  commandBarOpen: false,
  theme: saved<Theme>("theme", "system"),
  defaultMode: saved<RuntimeMode>("defaultMode", "ask"),
  defaultAgent: saved<string | null>("defaultAgent", null),
  changesVersion: {},
  toasts: [],
  loginResults: {},
  openTargets: [],
  comments: saved<Record<string, ReviewComment[]>>("comments", {}),
  terminalOpen: {},
  lastProject: saved<string | null>("lastProject", null),
  collapsed: saved<string[]>("collapsed", []),
  instructionsFor: null,
}));

/** Streamed text per item, kept apart so a delta re-renders only the item it belongs to. */
export const useLive = create<Record<string, string>>(() => ({}));

const set = useStore.setState;
const get = useStore.getState;

// ---------------------------------------------------------------------------
// Actions

let toastId = 0;
export function toast(message: string, tone: Toast["tone"] = "info"): void {
  const id = ++toastId;
  set((s) => ({ toasts: [...s.toasts, { id, message, tone }] }));
  setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), tone === "error" ? 7000 : 3500);
}

/** Runs a request, showing its error as a toast. Resolves undefined on failure. */
export async function attempt<T>(promise: Promise<T>): Promise<T | undefined> {
  try {
    return await promise;
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), "error");
    return undefined;
  }
}

export function select(selection: Selection): void {
  set({ selection });
  persist("selection", selection);
  if (selection?.kind === "group") {
    const members = groupSessions(get().sessions, selection.id);
    for (const session of members) void loadTranscript(session.id);
    if (members[0]) setCollapsed(members[0].projectId, false);
  }
  if (selection?.kind === "session") {
    void loadTranscript(selection.id);
    const projectId = get().sessions[selection.id]?.projectId;
    if (projectId) {
      rememberProject(projectId);
      // A session picked from elsewhere (⌘K, a notification) shows in the sidebar.
      setCollapsed(projectId, false);
    }
  }
}

export function rememberProject(projectId: string): void {
  if (get().lastProject === projectId) return;
  set({ lastProject: projectId });
  persist("lastProject", projectId);
}

export function setCollapsed(projectId: string, collapsed: boolean): void {
  const current = get().collapsed;
  if (current.includes(projectId) === collapsed) return;
  const next = collapsed ? [...current, projectId] : current.filter((id) => id !== projectId);
  set({ collapsed: next });
  persist("collapsed", next);
}

export function setTheme(theme: Theme): void {
  set({ theme });
  persist("theme", theme);
  applyTheme();
}

export function applyTheme(): void {
  const { theme } = get();
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  void window.harness.setTheme(theme);
}

export function togglePanel(open?: boolean): void {
  const panelOpen = open ?? !get().panelOpen;
  set({ panelOpen });
  persist("panelOpen", panelOpen);
}

/** Opens the changes panel on a file. */
export function focusChange(path: string | null): void {
  set({ panelOpen: true, panelTab: "changes", changesFile: path });
  persist("panelOpen", true);
}

export function setComments(sessionId: string, update: (comments: ReviewComment[]) => ReviewComment[]): void {
  const next = update(get().comments[sessionId] ?? []);
  const comments = { ...get().comments };
  if (next.length > 0) comments[sessionId] = next;
  else delete comments[sessionId];
  set({ comments });
  persist("comments", comments);
}

export function toggleTerminal(sessionId: string, open?: boolean): void {
  set((s) => ({ terminalOpen: { ...s.terminalOpen, [sessionId]: open ?? !s.terminalOpen[sessionId] } }));
}

export function setDefaults(defaults: { mode?: RuntimeMode; agent?: string }): void {
  if (defaults.mode) {
    set({ defaultMode: defaults.mode });
    persist("defaultMode", defaults.mode);
  }
  if (defaults.agent) {
    set({ defaultAgent: defaults.agent });
    persist("defaultAgent", defaults.agent);
  }
}

export async function loadTranscript(sessionId: string): Promise<void> {
  const detail = await daemon.request("sessions.detail", { sessionId }).catch(() => undefined);
  if (!detail) return;
  applyDetail(detail);
}

function applyDetail(detail: SessionDetail): void {
  const requests: Record<string, AgentRequest> = {};
  for (const request of detail.requests) requests[request.id] = request;
  set((s) => ({
    sessions: { ...s.sessions, [detail.session.id]: detail.session },
    transcripts: {
      ...s.transcripts,
      [detail.session.id]: { turns: detail.turns, items: detail.items, requests, plans: detail.plans },
    },
  }));
}

async function loadState(): Promise<void> {
  const state = await daemon.request("app.state");
  const sessions: Record<string, SessionView> = {};
  for (const session of state.sessions) sessions[session.id] = session;
  set({ connected: true, loaded: true, git: state.git, agents: state.agents, projects: state.projects, sessions, openTargets: state.openTargets });
  const { selection } = get();
  if (selection?.kind === "session") {
    if (sessions[selection.id]) void loadTranscript(selection.id);
    else select(null);
  }
  // Transcripts loaded before a reconnect may be stale.
  for (const id of Object.keys(get().transcripts)) if (id !== (selection?.kind === "session" ? selection.id : "")) void loadTranscript(id);
}

// ---------------------------------------------------------------------------
// Events

function updateTranscript(sessionId: string, update: (t: Transcript) => Transcript): void {
  const current = get().transcripts[sessionId];
  if (!current) return;
  set((s) => ({ transcripts: { ...s.transcripts, [sessionId]: update(current) } }));
}

function applyAgentEvent(sessionId: string, event: AgentEvent): void {
  switch (event.type) {
    case "output.delta":
      useLive.setState((live) => ({ [event.itemId]: (live[event.itemId] ?? "") + event.chunk }));
      return;
    case "turn.started":
      updateTranscript(sessionId, (t) =>
        t.turns.some((turn) => turn.id === event.turnId)
          ? t
          : {
              ...t,
              turns: [
                ...t.turns,
                {
                  id: event.turnId,
                  ordinal: t.turns.length + 1,
                  status: "running",
                  startedAt: Date.now(),
                  endedAt: null,
                  failure: null,
                  usage: null,
                  reverted: false,
                  revertible: true,
                },
              ],
            },
      );
      return;
    case "item.updated": {
      const item = event.item;
      updateTranscript(sessionId, (t) => {
        const index = t.items.findIndex((existing) => existing.id === item.id);
        const items = index === -1 ? [...t.items, item] : t.items.map((existing, i) => (i === index ? item : existing));
        return { ...t, items };
      });
      if (item.status !== "in-progress") {
        useLive.setState((live) => {
          if (!(item.id in live)) return live;
          const next = { ...live };
          delete next[item.id];
          return next;
        }, true);
      }
      if (item.kind === "file-change" && item.status === "completed") bumpChanges(sessionId);
      return;
    }
    case "request.updated":
      updateTranscript(sessionId, (t) => ({ ...t, requests: { ...t.requests, [event.request.id]: event.request } }));
      return;
    case "plan.updated":
      updateTranscript(sessionId, (t) => ({ ...t, plans: { ...t.plans, [event.turnId]: event.steps } }));
      return;
    case "usage.updated":
      updateTranscript(sessionId, (t) => ({
        ...t,
        turns: t.turns.map((turn) => (turn.id === event.turnId ? { ...turn, usage: event.usage } : turn)),
      }));
      return;
    case "turn.ended":
      updateTranscript(sessionId, (t) => ({
        ...t,
        turns: t.turns.map((turn) =>
          turn.id === event.turnId ? { ...turn, status: event.status, endedAt: Date.now(), failure: event.failure ?? null } : turn,
        ),
      }));
      bumpChanges(sessionId);
      return;
    case "session.updated":
      if (event.status === "error" && event.detail) toast(event.detail, "error");
      return;
    case "raw":
      return;
  }
}

function bumpChanges(sessionId: string): void {
  set((s) => ({ changesVersion: { ...s.changesVersion, [sessionId]: (s.changesVersion[sessionId] ?? 0) + 1 } }));
}

function applyEvent(event: DaemonEvent): void {
  switch (event.type) {
    case "agent":
      applyAgentEvent(event.sessionId, event.event);
      return;
    case "session": {
      const previous = get().sessions[event.session.id];
      set((s) => ({ sessions: { ...s.sessions, [event.session.id]: event.session } }));
      if (previous && JSON.stringify(previous.diff) !== JSON.stringify(event.session.diff)) bumpChanges(event.session.id);
      return;
    }
    case "agents":
      set({ agents: event.agents });
      return;
    case "projects":
      set({ projects: event.projects });
      return;
    case "login.finished":
      set((s) => ({ loginResults: { ...s.loginResults, [event.agentId]: event.auth } }));
      return;
    case "terminal.output":
    case "terminal.exit":
      for (const listener of terminalListeners) listener(event);
      return;
  }
}

type TerminalEvent = Extract<DaemonEvent, { type: "terminal.output" | "terminal.exit" }>;
const terminalListeners = new Set<(event: TerminalEvent) => void>();
export function onTerminal(listener: (event: TerminalEvent) => void): () => void {
  terminalListeners.add(listener);
  return () => terminalListeners.delete(listener);
}

export function bootstrap(): void {
  applyTheme();
  daemon.on(applyEvent);
  daemon.onConnect(() => {
    void loadState().catch((error: unknown) => {
      toast(error instanceof DaemonError ? error.message : "Harness couldn't load its state.", "error");
    });
  });
}

// ---------------------------------------------------------------------------
// Selectors

const ORDER: Record<SessionView["status"], number> = { "needs-you": 0, working: 1, ready: 2, failed: 3, idle: 4, landed: 5 };

/** Sessions of a project, the ones that need attention first, then the most recent. */
export function projectSessions(sessions: Record<string, SessionView>, projectId: string): SessionView[] {
  return Object.values(sessions)
    .filter((session) => session.projectId === projectId)
    .sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.updatedAt - a.updatedAt);
}

export function agentReady(agent: AgentView | undefined): boolean {
  const auth = agent?.status.auth?.kind;
  return agent?.status.install.kind === "installed" && (auth === "signed-in" || auth === "unchecked");
}

/** Agents worth listing: every built-in one, and extra (ACP) agents once installed. */
export function visibleAgents(agents: ReadonlyArray<AgentView>): AgentView[] {
  return agents.filter((agent) => !agent.optional || agent.status.install.kind !== "not-installed");
}

/** The attempts of one task, in the order they were started. */
export function groupSessions(sessions: Record<string, SessionView>, groupId: string): SessionView[] {
  return Object.values(sessions)
    .filter((session) => session.groupId === groupId)
    .sort((a, b) => a.createdAt - b.createdAt);
}
