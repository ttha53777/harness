/**
 * The contract between Harness and every coding agent it drives.
 *
 * Adapters translate an agent's native protocol into these types; nothing above
 * the adapter layer may depend on which agent produced an event. Orchestration
 * reads `Capabilities`, never agent ids.
 *
 * Event model: `item.updated`, `request.updated` and `plan.updated` are upserts
 * keyed by id and are persisted. `output.delta` is live-only: it is shown to
 * whoever is watching and never stored; the final text arrives in the item.
 */

// ---------------------------------------------------------------------------
// Policy and capabilities

/**
 * How much the agent may do without asking.
 * - `ask`: every action outside the agent's own safe list asks first.
 * - `auto-edit`: file edits in the workspace run; commands ask.
 * - `full-auto`: nothing asks, within the agent's own sandbox if it has one.
 */
export type RuntimeMode = "ask" | "auto-edit" | "full-auto";

/** `plan` asks the agent to propose a plan and change nothing. */
export type InteractionMode = "default" | "plan";

export interface RuntimePolicy {
  readonly mode: RuntimeMode;
  readonly interaction: InteractionMode;
}

export interface ModelInfo {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly isDefault?: boolean;
}

/**
 * What an agent can really do. A capability is declared only when the agent
 * enforces it natively; Harness never emulates a missing one.
 */
export interface Capabilities {
  readonly resume: boolean;
  /** A message sent while a turn runs reaches the running turn. */
  readonly steer: boolean;
  readonly rollback: boolean;
  readonly fork: boolean;
  readonly plan: boolean;
  readonly images: boolean;
  /** Runtime modes the agent enforces itself. */
  readonly modes: ReadonlyArray<RuntimeMode>;
  readonly models: ReadonlyArray<ModelInfo>;
}

// ---------------------------------------------------------------------------
// Installation and sign-in (owned by the agent's own CLI, never by Harness)

export interface AuthMethod {
  readonly id: string;
  readonly label: string;
}

export type AuthState =
  | { readonly kind: "signed-in"; readonly method: string; readonly account?: string; readonly plan?: string }
  | { readonly kind: "signed-out"; readonly methods: ReadonlyArray<AuthMethod> }
  | { readonly kind: "unknown"; readonly detail: string }
  /**
   * The agent can't say whether it's signed in without starting a session, so
   * it's treated as usable: a session that needs sign-in fails with an `auth`
   * failure, and these methods sign in.
   */
  | { readonly kind: "unchecked"; readonly detail: string; readonly methods: ReadonlyArray<AuthMethod> };

export type InstallState =
  | { readonly kind: "installed"; readonly path: string; readonly version: string }
  | { readonly kind: "not-installed"; readonly installHint: string }
  | {
      readonly kind: "unsupported-version";
      readonly path: string;
      readonly version: string;
      readonly minimum: string;
      readonly detail: string;
    };

export interface AgentStatus {
  readonly install: InstallState;
  /** Absent when the agent is not usable, so there is nothing to sign in to. */
  readonly auth?: AuthState;
}

/**
 * A sign-in that the agent completes itself: it gives a URL (and, for
 * device-code sign-in, a code to enter there), and the vendor's site hands
 * the result straight back to the agent. Harness only shows the URL and code.
 */
export interface BrowserLogin {
  readonly kind: "browser";
  readonly id: string;
  readonly url: Promise<string | undefined>;
  readonly userCode: Promise<string | undefined>;
  /** Settles when the agent reports the sign-in finished, with its new state. */
  readonly done: Promise<AuthState>;
  cancel(): Promise<void>;
}

/**
 * A sign-in the user does in the agent's own CLI. Harness runs the command in
 * a terminal the user types into, so anything the user pastes (such as a
 * one-time code) goes to the agent and never through Harness. When the
 * terminal exits, check `status` again.
 */
export interface TerminalLogin {
  readonly kind: "terminal";
  readonly id: string;
  readonly command: {
    readonly file: string;
    readonly args: ReadonlyArray<string>;
    readonly env: Readonly<Record<string, string>>;
    readonly cwd?: string;
  };
}

export type LoginFlow = BrowserLogin | TerminalLogin;

export interface AgentAuth {
  status(): Promise<AuthState>;
  login(methodId: string): Promise<LoginFlow>;
  logout(): Promise<AuthState>;
}

// ---------------------------------------------------------------------------
// Turn items

export type ItemStatus = "in-progress" | "completed" | "failed" | "declined";

interface ItemBase {
  readonly id: string;
  readonly turnId: string;
  readonly status: ItemStatus;
  /** Set for work done by a subagent: the id of the subagent item it belongs to. */
  readonly parentId?: string;
}

export interface FileChange {
  readonly path: string;
  readonly kind: "add" | "modify" | "delete" | "rename";
  readonly movePath?: string;
  /** Unified diff when the agent reports one. */
  readonly diff?: string;
}

export type TurnItem =
  | (ItemBase & { readonly kind: "user-message"; readonly text: string })
  | (ItemBase & { readonly kind: "agent-message"; readonly text: string })
  | (ItemBase & { readonly kind: "reasoning"; readonly text: string })
  | (ItemBase & {
      readonly kind: "command";
      readonly command: string;
      readonly cwd?: string;
      /** Final output, possibly truncated. Live output arrives as `output.delta`. */
      readonly output: string;
      readonly exitCode?: number;
    })
  | (ItemBase & { readonly kind: "file-change"; readonly changes: ReadonlyArray<FileChange> })
  | (ItemBase & {
      readonly kind: "tool-call";
      readonly tool: string;
      /** One line for the transcript, e.g. "Read src/app.ts". */
      readonly title: string;
      readonly input: unknown;
      readonly output?: string;
      /** MCP server name, for MCP tools. Untrusted text. */
      readonly server?: string;
    })
  | (ItemBase & { readonly kind: "web-search"; readonly query: string })
  | (ItemBase & { readonly kind: "subagent"; readonly description: string; readonly result?: string })
  | (ItemBase & { readonly kind: "error"; readonly message: string });

export type TurnItemKind = TurnItem["kind"];

// ---------------------------------------------------------------------------
// Requests: approvals and questions the agent puts to the user

export type Decision = "accept" | "accept-for-session" | "decline" | "cancel";

export interface Question {
  readonly id: string;
  readonly header?: string;
  readonly text: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly description?: string }>;
  readonly multiSelect?: boolean;
}

export type RequestStatus = "pending" | "resolved" | "cancelled";

export type AgentRequest =
  | {
      readonly id: string;
      readonly kind: "approval";
      readonly turnId: string;
      readonly status: RequestStatus;
      readonly subject: "command" | "file-change" | "tool" | "permissions";
      /** e.g. "Claude wants to run a command". */
      readonly title: string;
      readonly itemId?: string;
      readonly command?: string;
      readonly cwd?: string;
      readonly paths?: ReadonlyArray<string>;
      /** Why the agent asked, when it says. Untrusted text. */
      readonly reason?: string;
      /** Decisions the agent accepts for this request. Always includes `decline`. */
      readonly options: ReadonlyArray<Decision>;
      readonly decision?: Decision;
    }
  | {
      readonly id: string;
      readonly kind: "question";
      readonly turnId: string;
      readonly status: RequestStatus;
      /** The tool call that asked, when the agent has one. */
      readonly itemId?: string;
      readonly questions: ReadonlyArray<Question>;
      readonly answers?: Readonly<Record<string, ReadonlyArray<string>>>;
    };

export type RequestAnswer =
  | { readonly decision: Decision; readonly note?: string }
  | { readonly answers: Readonly<Record<string, ReadonlyArray<string>>> };

// ---------------------------------------------------------------------------
// Events

export type SessionStatus = "starting" | "ready" | "running" | "waiting" | "stopped" | "error";

export interface PlanStep {
  readonly text: string;
  readonly status: "pending" | "in-progress" | "completed";
}

export interface Usage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly contextWindow?: number;
  readonly costUsd?: number;
}

export type FailureKind = "usage-limit" | "auth" | "network" | "process-exit" | "provider" | "unknown";

export interface Failure {
  readonly kind: FailureKind;
  readonly message: string;
  /** Epoch ms when a usage limit resets, when known. */
  readonly resetsAt?: number;
}

export type TurnEndStatus = "completed" | "interrupted" | "failed";

export type AgentEvent =
  | {
      readonly type: "session.updated";
      readonly status: SessionStatus;
      readonly nativeId?: string;
      readonly model?: string;
      readonly detail?: string;
    }
  | { readonly type: "turn.started"; readonly turnId: string }
  | { readonly type: "item.updated"; readonly item: TurnItem }
  | { readonly type: "output.delta"; readonly itemId: string; readonly chunk: string }
  | { readonly type: "request.updated"; readonly request: AgentRequest }
  | { readonly type: "plan.updated"; readonly turnId: string; readonly steps: ReadonlyArray<PlanStep> }
  | { readonly type: "usage.updated"; readonly turnId: string; readonly usage: Usage }
  | {
      readonly type: "turn.ended";
      readonly turnId: string;
      readonly status: TurnEndStatus;
      readonly failure?: Failure;
      /** False when the agent's conversation cannot take another turn. */
      readonly reusable: boolean;
    }
  /** Escape hatch for agent-specific features the shared protocol cannot represent yet. */
  | { readonly type: "raw"; readonly provider: string; readonly payload: unknown };

export type AgentEventType = AgentEvent["type"];

// ---------------------------------------------------------------------------
// Sessions and providers

export interface SessionOptions {
  /** Harness's own id for the session. */
  readonly sessionId: string;
  readonly cwd: string;
  readonly policy: RuntimePolicy;
  readonly model?: string;
  /** Resume the agent's own session or thread. */
  readonly resume?: { readonly nativeId: string };
  /** Extra text appended to the agent's own system instructions. */
  readonly instructions?: string;
}

export interface UserTurn {
  readonly turnId: string;
  readonly text: string;
  /**
   * Context from Harness that the agent reads before the text, such as that the
   * user reverted its files. Sent to the agent, not shown as the user's words.
   */
  readonly note?: string;
}

/** What the agent receives for a turn: the note, if any, then the user's text. */
export function turnInput(turn: UserTurn): string {
  return turn.note ? `<harness-note>\n${turn.note}\n</harness-note>\n\n${turn.text}` : turn.text;
}

export interface AgentSession {
  /** The agent's own session or thread id, once known. */
  readonly nativeId: string | undefined;
  /** One consumer. Ends after `close()` or when the agent process is gone. */
  readonly events: AsyncIterable<AgentEvent>;
  /** Resolves once the agent has accepted the turn, not when the turn ends. */
  startTurn(turn: UserTurn): Promise<void>;
  /** Present only when `Capabilities.steer` is true. */
  steer?(text: string): Promise<void>;
  interrupt(): Promise<void>;
  respond(requestId: string, answer: RequestAnswer): Promise<void>;
  /** Present only when the agent can switch modes mid-session. */
  setPolicy?(policy: RuntimePolicy): Promise<void>;
  close(): Promise<void>;
}

export interface AgentProvider {
  readonly id: string;
  readonly label: string;
  readonly auth: AgentAuth;
  /**
   * The project instructions file the agent reads at a repository's root, such
   * as AGENTS.md or CLAUDE.md, when it reads one and follows `@AGENTS.md` imports
   * in it (or reads AGENTS.md itself).
   */
  readonly instructionsFile?: string;
  /** An extra agent: listed only once it's installed. */
  readonly optional?: boolean;
  /** Where to read how to install it. */
  readonly installUrl?: string;
  /** Passive: never opens a session, starts MCP servers or runs hooks. */
  status(): Promise<AgentStatus>;
  capabilities(): Promise<Capabilities>;
  open(options: SessionOptions): Promise<AgentSession>;
}
