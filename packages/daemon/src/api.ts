/**
 * The contract between the interface and the daemon. The interface sends
 * requests and renders events; it never touches the filesystem or an agent.
 * Types only: the renderer imports this file without pulling in Node code.
 */
import type {
  AgentEvent,
  AgentRequest,
  AgentStatus,
  AuthState,
  Capabilities,
  Failure,
  PlanStep,
  RequestAnswer,
  RuntimeMode,
  SessionStatus,
  TurnItem,
  Usage,
} from "@harness/protocol";

/** The one status a session shows. Colour in the interface means only this. */
export type DisplayStatus = "working" | "needs-you" | "ready" | "failed" | "idle" | "landed";

export interface AgentView {
  readonly id: string;
  readonly label: string;
  readonly status: AgentStatus;
  readonly capabilities: Capabilities | null;
}

export interface ProjectView {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

/** Another open session in the same repository that changed some of the same files. */
export interface OverlapView {
  readonly sessionId: string;
  /** Files both sessions changed. */
  readonly files: string[];
  /** Files where landing both would conflict: empty when they merge cleanly, null until checked. */
  readonly conflicts: string[] | null;
}

/** Somewhere Harness can open a session's folder. */
export interface OpenTarget {
  readonly id: string;
  readonly label: string;
}

export interface SessionView {
  readonly id: string;
  readonly projectId: string;
  readonly provider: string;
  readonly title: string;
  readonly branch: string | null;
  readonly baseBranch: string | null;
  readonly cwd: string;
  readonly mode: RuntimeMode;
  readonly model: string | null;
  readonly status: DisplayStatus;
  readonly agentStatus: SessionStatus;
  readonly diff: { readonly files: number; readonly added: number; readonly removed: number } | null;
  readonly outcome: "merged" | "discarded" | null;
  readonly lastFailure: Failure | null;
  /** When the running turn started, for the working timer. */
  readonly turnStartedAt: number | null;
  readonly overlaps: OverlapView[];
  /** The base branch moved on since the session started and now conflicts in these files. */
  readonly baseConflicts: string[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TurnView {
  readonly id: string;
  readonly ordinal: number;
  readonly status: "running" | "completed" | "interrupted" | "failed";
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly failure: Failure | null;
  readonly usage: Usage | null;
  /** The user reverted the files to before this turn or an earlier one. */
  readonly reverted: boolean;
  /** Whether the files can be put back to how they were before this turn. */
  readonly revertible: boolean;
}

export interface SessionDetail {
  readonly session: SessionView;
  readonly turns: TurnView[];
  readonly items: TurnItem[];
  readonly requests: AgentRequest[];
  readonly plans: Record<string, PlanStep[]>;
}

export interface FileChangeView {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  readonly binary: boolean;
}

export interface ChangesView {
  readonly files: FileChangeView[];
  readonly patch: string;
  /** Set when the session has nothing on disk to show (landed or discarded). */
  readonly unavailable?: string;
}

export interface AppState {
  readonly git: { readonly version: string | null; readonly supported: boolean };
  readonly agents: AgentView[];
  readonly projects: ProjectView[];
  readonly sessions: SessionView[];
  /** Apps on this Mac that can open a session's folder. */
  readonly openTargets: OpenTarget[];
}

export type LoginStart =
  | { readonly kind: "terminal"; readonly terminalId: string }
  | { readonly kind: "browser"; readonly url: string | null; readonly userCode: string | null };

/** Requests: method name to params and result. */
export interface Api {
  "app.state": { params: Record<string, never>; result: AppState };
  "agents.refresh": { params: Record<string, never>; result: AgentView[] };
  "agents.login": { params: { agentId: string; methodId: string; cols?: number; rows?: number }; result: LoginStart };
  "agents.logout": { params: { agentId: string }; result: AgentView[] };
  "terminal.write": { params: { id: string; data: string }; result: null };
  "terminal.resize": { params: { id: string; cols: number; rows: number }; result: null };
  "terminal.close": { params: { id: string }; result: null };
  /** A shell in the session's worktree. */
  "terminal.open": { params: { sessionId: string; cols: number; rows: number }; result: { terminalId: string } };
  "projects.add": { params: { path: string }; result: ProjectView };
  "projects.remove": { params: { projectId: string }; result: null };
  "sessions.create": {
    params: { projectId: string; provider: string; model?: string; mode: RuntimeMode; prompt: string };
    result: SessionView;
  };
  "sessions.detail": { params: { sessionId: string }; result: SessionDetail };
  "sessions.send": { params: { sessionId: string; text: string }; result: null };
  "sessions.steer": { params: { sessionId: string; text: string }; result: null };
  "sessions.interrupt": { params: { sessionId: string }; result: null };
  "sessions.respond": { params: { sessionId: string; requestId: string; answer: RequestAnswer }; result: null };
  "sessions.setMode": { params: { sessionId: string; mode: RuntimeMode }; result: SessionView };
  "sessions.rename": { params: { sessionId: string; title: string }; result: SessionView };
  "sessions.changes": { params: { sessionId: string }; result: ChangesView };
  "sessions.land": { params: { sessionId: string; message: string }; result: SessionView };
  "sessions.discard": { params: { sessionId: string }; result: SessionView };
  /** Puts the files back to how they were before a turn. */
  "sessions.revert": { params: { sessionId: string; turnId: string }; result: SessionView };
  "sessions.openIn": { params: { sessionId: string; target: string }; result: null };
}

export type Method = keyof Api;
export type Params<M extends Method> = Api[M]["params"];
export type Result<M extends Method> = Api[M]["result"];

export type DaemonEvent =
  | { readonly type: "agent"; readonly sessionId: string; readonly event: AgentEvent }
  | { readonly type: "session"; readonly session: SessionView }
  | { readonly type: "agents"; readonly agents: AgentView[] }
  | { readonly type: "projects"; readonly projects: ProjectView[] }
  | { readonly type: "terminal.output"; readonly id: string; readonly data: string }
  | { readonly type: "terminal.exit"; readonly id: string; readonly code: number }
  | { readonly type: "login.finished"; readonly agentId: string; readonly auth: AuthState };

/** Wire format. */
export type ClientMessage = { readonly id: number; readonly method: Method; readonly params: unknown };
export type ServerMessage =
  | { readonly id: number; readonly result: unknown }
  | { readonly id: number; readonly error: { readonly message: string; readonly code?: string } }
  | { readonly event: DaemonEvent };
