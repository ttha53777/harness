import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename } from "node:path";

import type {
  AgentEvent,
  AgentProvider,
  AgentSession,
  RequestAnswer,
  RuntimePolicy,
  TurnEndStatus,
} from "@harness/protocol";

import { createCheckpoint, createWorktree, removeWorktree, repositoryRoot, restoreCheckpoint, runSetup, slugify } from "./git.ts";
import type { ProjectRow, SessionRow, Store } from "./store.ts";

export interface SessionEvent {
  readonly sessionId: string;
  readonly event: AgentEvent;
}

export interface CreateSessionInput {
  readonly projectId: string;
  readonly provider: string;
  readonly title: string;
  readonly policy: RuntimePolicy;
  readonly model?: string;
  /** Work in a new worktree (the default) or directly in the repository. */
  readonly isolation?: "worktree" | "local";
  /** Links the attempts of one task run on several agents. */
  readonly groupId?: string;
  /** Added to the branch name, to tell attempts at the same task apart. */
  readonly branchSuffix?: string;
}

export interface TurnResult {
  readonly turnId: string;
  readonly status: TurnEndStatus;
}

interface Live {
  readonly agent: AgentSession;
  readonly pump: Promise<void>;
}

/**
 * Owns agent sessions: creates their worktrees, opens and resumes them by
 * their native ids, saves every saved event and fans live events out.
 */
export class SessionManager {
  readonly #live = new Map<string, Live>();
  readonly #opening = new Map<string, Promise<Live>>();
  readonly #listeners = new Set<(event: SessionEvent) => void>();
  readonly #turnWaiters = new Map<string, (result: TurnResult) => void>();
  readonly #checkpoints = new Map<string, string>();

  constructor(
    private readonly options: {
      readonly store: Store;
      readonly providers: ReadonlyArray<AgentProvider>;
      /** Where worktrees go, such as ~/Library/Application Support/Harness/worktrees. */
      readonly worktreeRoot: string;
    },
  ) {
    options.store.settleAfterRestart();
  }

  get store(): Store {
    return this.options.store;
  }

  provider(id: string): AgentProvider {
    const provider = this.options.providers.find((candidate) => candidate.id === id);
    if (!provider) throw new Error(`No agent "${id}".`);
    return provider;
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async addProject(path: string, setupCommand: string | null = null): Promise<ProjectRow> {
    const root = await repositoryRoot(path);
    if (!root) throw new Error(`${path} is not in a git repository.`);
    const resolved = await realpath(root);
    return (
      this.store.projectByPath(resolved) ??
      this.store.addProject({ id: randomUUID(), path: resolved, name: basename(resolved), setupCommand })
    );
  }

  async createSession(input: CreateSessionInput): Promise<SessionRow> {
    const project = this.store.project(input.projectId);
    if (!project) throw new Error(`No project ${input.projectId}.`);
    this.provider(input.provider);
    const id = randomUUID();
    const worktree =
      input.isolation === "local"
        ? undefined
        : await createWorktree({ repo: project.path, root: this.options.worktreeRoot, slug: input.branchSuffix ? `${slugify(input.title, 28)}-${slugify(input.branchSuffix, 14)}` : slugify(input.title) });
    if (worktree && project.setupCommand) {
      const setup = await runSetup({ worktree: worktree.path, repo: project.path, command: project.setupCommand });
      if (!setup.ok) {
        await removeWorktree({ repo: project.path, worktree });
        throw new Error(`The project's setup command failed:\n${setup.output.slice(-2000)}`);
      }
    }
    return this.store.addSession({
      id,
      projectId: project.id,
      provider: input.provider,
      nativeId: null,
      title: input.title,
      cwd: worktree?.path ?? project.path,
      worktreePath: worktree?.path ?? null,
      branch: worktree?.branch ?? null,
      baseCommit: worktree?.baseCommit ?? null,
      baseBranch: worktree?.baseBranch ?? null,
      policy: input.policy,
      model: input.model ?? null,
      ...(input.groupId ? { groupId: input.groupId } : {}),
    });
  }

  /**
   * Starts a turn, opening the agent (or resuming it by its native id) first
   * if it isn't running. Resolves once the agent has accepted the turn; use
   * `waitForTurn` for its end.
   */
  /** `context` is extra for the agent to read with this message only, such as another session's work. */
  async sendTurn(sessionId: string, text: string, context?: string): Promise<string> {
    const live = await this.#ensureLive(sessionId);
    const row = this.#session(sessionId);
    const turnId = randomUUID();
    if (row.worktreePath) {
      const checkpoint = await createCheckpoint({
        worktree: row.worktreePath,
        ref: `refs/harness/checkpoints/${sessionId}/${turnId}`,
        message: `Before turn ${turnId}`,
      });
      this.#checkpoints.set(turnId, checkpoint);
    }
    const pending = this.#session(sessionId).pendingNote;
    const note = [pending, context].filter(Boolean).join("\n\n");
    await live.agent.startTurn({ turnId, text, ...(note ? { note } : {}) });
    if (pending) this.store.updateSession(sessionId, { pendingNote: null });
    return turnId;
  }

  /**
   * Puts the worktree's files back to how they were before a turn, from the
   * checkpoint taken then. That turn and later ones are marked reverted, and
   * the agent is told with the next message, since it still remembers them.
   */
  async revert(sessionId: string, turnId: string): Promise<void> {
    const row = this.#session(sessionId);
    if (!row.worktreePath) throw new Error("This session works in your checkout directly, so it has no checkpoints.");
    const turn = this.store.turns(sessionId).find((candidate) => candidate.id === turnId);
    if (!turn) throw new Error("That turn no longer exists.");
    if (turn.reverted) throw new Error("Those changes were already reverted.");
    if (!turn.checkpoint) throw new Error("There's no checkpoint from before that message.");
    await restoreCheckpoint({ worktree: row.worktreePath, commit: turn.checkpoint });
    this.store.markReverted(sessionId, turn.ordinal);
    const prompt = this.store.items(sessionId, turnId).find((item) => item.kind === "user-message");
    const quoted = prompt?.kind === "user-message" ? prompt.text.trim().split("\n")[0]!.slice(0, 120) : "";
    this.store.updateSession(sessionId, {
      pendingNote:
        `The user reverted every file in your working directory to how it was before their message` +
        `${quoted ? ` "${quoted}"` : ""}. The changes made from that message on are gone, though the conversation ` +
        `about them still happened. Look at the files again before relying on anything you changed since.`,
    });
  }

  waitForTurn(turnId: string): Promise<TurnResult> {
    const turn = this.#findTurn(turnId);
    if (turn && turn.status !== "running") return Promise.resolve({ turnId, status: turn.status });
    return new Promise((resolve) => this.#turnWaiters.set(turnId, resolve));
  }

  /** Answers a pending request. An answer to one already settled is ignored: a second key press, say. */
  async respond(sessionId: string, requestId: string, answer: RequestAnswer): Promise<void> {
    const known = this.store.requests(sessionId).find((request) => request.id === requestId);
    if (known && known.status !== "pending") return;
    const live = this.#live.get(sessionId);
    if (!live) throw new Error("That session isn't running; its requests were cancelled.");
    await live.agent.respond(requestId, answer);
  }

  async interrupt(sessionId: string): Promise<void> {
    await this.#live.get(sessionId)?.agent.interrupt();
  }

  async steer(sessionId: string, text: string): Promise<void> {
    const live = this.#live.get(sessionId);
    if (!live?.agent.steer) throw new Error("This agent can't be steered mid-turn.");
    await live.agent.steer(text);
  }

  async setPolicy(sessionId: string, policy: RuntimePolicy): Promise<void> {
    this.store.updateSession(sessionId, { policy });
    await this.#live.get(sessionId)?.agent.setPolicy?.(policy);
  }

  /** Stops the agent process. The session can be resumed later. */
  async stop(sessionId: string): Promise<void> {
    const live = this.#live.get(sessionId);
    if (!live) return;
    await live.agent.close();
    await live.pump;
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.#live.keys()].map((id) => this.stop(id)));
  }

  isLive(sessionId: string): boolean {
    return this.#live.has(sessionId);
  }

  // ---------------------------------------------------------------------------

  #session(sessionId: string): SessionRow {
    const row = this.store.session(sessionId);
    if (!row) throw new Error(`No session ${sessionId}.`);
    return row;
  }

  #findTurn(turnId: string) {
    for (const session of this.store.sessions()) {
      const turn = this.store.turns(session.id).find((candidate) => candidate.id === turnId);
      if (turn) return turn;
    }
    return undefined;
  }

  #ensureLive(sessionId: string): Promise<Live> {
    const live = this.#live.get(sessionId);
    if (live) return Promise.resolve(live);
    let opening = this.#opening.get(sessionId);
    if (!opening) {
      opening = this.#open(sessionId).finally(() => this.#opening.delete(sessionId));
      this.#opening.set(sessionId, opening);
    }
    return opening;
  }

  async #open(sessionId: string): Promise<Live> {
    const row = this.#session(sessionId);
    const agent = await this.provider(row.provider).open({
      sessionId,
      cwd: row.cwd,
      policy: row.policy,
      ...(row.model ? { model: row.model } : {}),
      ...(row.nativeId ? { resume: { nativeId: row.nativeId } } : {}),
    });
    if (agent.nativeId) this.store.updateSession(sessionId, { nativeId: agent.nativeId });
    const live: Live = { agent, pump: this.#pump(sessionId, agent) };
    this.#live.set(sessionId, live);
    return live;
  }

  async #pump(sessionId: string, agent: AgentSession): Promise<void> {
    try {
      for await (const event of agent.events) {
        this.store.apply(sessionId, event);
        if (event.type === "turn.started") {
          const checkpoint = this.#checkpoints.get(event.turnId);
          if (checkpoint) this.store.setCheckpoint(event.turnId, checkpoint);
          this.#checkpoints.delete(event.turnId);
        }
        for (const listener of this.#listeners) listener({ sessionId, event });
        if (event.type === "turn.ended") {
          this.#turnWaiters.get(event.turnId)?.({ turnId: event.turnId, status: event.status });
          this.#turnWaiters.delete(event.turnId);
        }
      }
    } finally {
      this.#live.delete(sessionId);
    }
  }
}
