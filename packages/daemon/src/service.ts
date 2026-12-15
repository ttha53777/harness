import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { loginShellPath } from "@harness/agent-host";
import type { AgentEvent, AgentProvider, RuntimeMode } from "@harness/protocol";
import { z } from "zod";

import type {
  AgentView,
  AppState,
  ChangesView,
  DaemonEvent,
  DisplayStatus,
  LoginStart,
  Method,
  Params,
  ProjectView,
  Result,
  SessionDetail,
  SessionView,
} from "./api.ts";
import { findOpenTargets, openIn } from "./apps.ts";
import { changedFiles, deleteRefs, diffBase, headCommit, diffPatch, gitVersion, landSquash, LandError, removeWorktree, snapshotTree } from "./git.ts";
import { OverlapTracker } from "./overlaps.ts";
import { SessionManager } from "./sessions.ts";
import { Store, type SessionRow } from "./store.ts";
import { Terminals } from "./terminals.ts";

const MIN_GIT = [2, 38] as const;
const MAX_PATCH_BYTES = 2 * 1024 * 1024;

const id = z.string().min(1).max(200);
const mode = z.enum(["ask", "auto-edit", "full-auto"]);
const answer = z.union([
  z.object({ decision: z.enum(["accept", "accept-for-session", "decline", "cancel"]), note: z.string().max(10_000).optional() }),
  z.object({ answers: z.record(z.string(), z.array(z.string().max(10_000)).max(50)) }),
]);
const empty = z.object({}).strict();

/** Every request's params are checked against these before anything runs. */
const SCHEMAS: { [M in Method]: z.ZodType<Params<M>> } = {
  "app.state": empty,
  "agents.refresh": empty,
  "agents.login": z.object({
    agentId: id,
    methodId: id,
    cols: z.number().int().min(10).max(500).optional(),
    rows: z.number().int().min(4).max(300).optional(),
  }),
  "agents.logout": z.object({ agentId: id }),
  "terminal.write": z.object({ id, data: z.string().max(64 * 1024) }),
  "terminal.resize": z.object({ id, cols: z.number().int().min(1).max(500), rows: z.number().int().min(1).max(300) }),
  "terminal.close": z.object({ id }),
  "terminal.open": z.object({ sessionId: id, cols: z.number().int().min(10).max(500), rows: z.number().int().min(4).max(300) }),
  "projects.add": z.object({ path: z.string().min(1).max(4096) }),
  "projects.remove": z.object({ projectId: id }),
  "sessions.create": z.object({
    projectId: id,
    provider: id,
    model: z.string().max(200).optional(),
    mode,
    prompt: z.string().trim().min(1).max(200_000),
  }),
  "sessions.detail": z.object({ sessionId: id }),
  "sessions.send": z.object({ sessionId: id, text: z.string().trim().min(1).max(200_000) }),
  "sessions.steer": z.object({ sessionId: id, text: z.string().trim().min(1).max(200_000) }),
  "sessions.interrupt": z.object({ sessionId: id }),
  "sessions.respond": z.object({ sessionId: id, requestId: id, answer }),
  "sessions.setMode": z.object({ sessionId: id, mode }),
  "sessions.rename": z.object({ sessionId: id, title: z.string().trim().min(1).max(200) }),
  "sessions.changes": z.object({ sessionId: id }),
  "sessions.land": z.object({ sessionId: id, message: z.string().trim().min(1).max(20_000) }),
  "sessions.discard": z.object({ sessionId: id }),
  "sessions.revert": z.object({ sessionId: id, turnId: id }),
  "sessions.openIn": z.object({ sessionId: id, target: id }),
} as { [M in Method]: z.ZodType<Params<M>> };

/** An error the interface can show as is. */
export class UserError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** A session title from the first line of its prompt. */
export function titleFromPrompt(prompt: string): string {
  const line = prompt.trim().split("\n")[0]!.replace(/\s+/g, " ").trim();
  if (line.length <= 60) return line;
  const cut = line.slice(0, 60);
  const space = cut.lastIndexOf(" ");
  return `${(space > 30 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, "")}…`;
}

export interface DaemonOptions {
  /** Where the database lives, such as ~/Library/Application Support/Harness. */
  readonly dataDir: string;
  readonly providers: ReadonlyArray<AgentProvider>;
  /** How long overlap checks wait for edits to settle. */
  readonly overlapDebounceMs?: number;
}

/**
 * Everything the interface can ask for, behind one `handle` entry point, and
 * everything it shows, as events. Transport-agnostic.
 */
export class DaemonService {
  readonly #store: Store;
  readonly #manager: SessionManager;
  readonly #terminals = new Terminals();
  readonly #listeners = new Set<(event: DaemonEvent) => void>();
  #agents: AgentView[] = [];
  #agentsLoading: Promise<AgentView[]> | undefined;
  #git: AppState["git"] | undefined;
  #openTargets: ReturnType<typeof findOpenTargets> | undefined;
  /** Shells opened in each session's worktree, closed when the session ends. */
  readonly #shells = new Map<string, Set<string>>();
  readonly #overlaps: OverlapTracker;

  private constructor(
    private readonly options: DaemonOptions,
    store: Store,
  ) {
    this.#store = store;
    this.#overlaps = new OverlapTracker({
      onChange: (ids) => {
        for (const sessionId of ids) if (this.#store.session(sessionId)) this.#publish(sessionId);
      },
      ...(options.overlapDebounceMs === undefined ? {} : { debounceMs: options.overlapDebounceMs }),
    });
    this.#manager = new SessionManager({ store, providers: options.providers, worktreeRoot: join(options.dataDir, "worktrees") });
    this.#manager.subscribe(({ sessionId, event }) => this.#onAgentEvent(sessionId, event));
    this.#terminals.subscribe((event) =>
      this.#emit(
        event.type === "output"
          ? { type: "terminal.output", id: event.id, data: event.data }
          : { type: "terminal.exit", id: event.id, code: event.code },
      ),
    );
  }

  static async start(options: DaemonOptions): Promise<DaemonService> {
    await mkdir(options.dataDir, { recursive: true });
    const service = new DaemonService(options, new Store(join(options.dataDir, "state.db")));
    void service.#refreshAgents();
    void service.#refreshAllDiffs();
    return service;
  }

  subscribe(listener: (event: DaemonEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async stop(): Promise<void> {
    this.#terminals.closeAll();
    await this.#manager.stopAll();
    this.#store.close();
  }

  /** Validates and runs one request. Throws UserError for problems the user can act on. */
  async handle<M extends Method>(method: M, rawParams: unknown): Promise<Result<M>> {
    const schema = SCHEMAS[method] as z.ZodType<Params<M>> | undefined;
    if (!schema) throw new UserError(`Unknown request ${String(method)}.`, "bad-request");
    const parsed = schema.safeParse(rawParams ?? {});
    if (!parsed.success) throw new UserError(`Invalid request ${method}: ${parsed.error.issues[0]?.message ?? "bad params"}.`, "bad-request");
    return (await this.#run(method, parsed.data)) as Result<M>;
  }

  async #run(method: Method, params: unknown): Promise<unknown> {
    switch (method) {
      case "app.state":
        return this.#appState();
      case "agents.refresh":
        return this.#refreshAgents(true);
      case "agents.login":
        return this.#login(params as Params<"agents.login">);
      case "agents.logout": {
        const { agentId } = params as Params<"agents.logout">;
        await this.#provider(agentId).auth.logout();
        return this.#refreshAgents(true);
      }
      case "terminal.write": {
        const p = params as Params<"terminal.write">;
        this.#terminals.write(p.id, p.data);
        return null;
      }
      case "terminal.resize": {
        const p = params as Params<"terminal.resize">;
        this.#terminals.resize(p.id, p.cols, p.rows);
        return null;
      }
      case "terminal.close":
        this.#terminals.close((params as Params<"terminal.close">).id);
        return null;
      case "terminal.open":
        return this.#openShell(params as Params<"terminal.open">);
      case "projects.add": {
        const project = await this.#manager.addProject((params as Params<"projects.add">).path).catch((error: Error) => {
          throw new UserError(error.message);
        });
        this.#emit({ type: "projects", projects: this.#projects() });
        return this.#projectView(project);
      }
      case "projects.remove": {
        const { projectId } = params as Params<"projects.remove">;
        const open = this.#store.sessions(projectId).filter((s) => !s.outcome && s.worktreePath);
        if (open.length > 0) throw new UserError("Land or discard this project's sessions first.");
        this.#store.removeProject(projectId);
        this.#emit({ type: "projects", projects: this.#projects() });
        return null;
      }
      case "sessions.create":
        return this.#create(params as Params<"sessions.create">);
      case "sessions.detail":
        return this.#detail((params as Params<"sessions.detail">).sessionId);
      case "sessions.send": {
        const p = params as Params<"sessions.send">;
        this.#open(p.sessionId);
        await this.#manager.sendTurn(p.sessionId, p.text);
        return null;
      }
      case "sessions.steer": {
        const p = params as Params<"sessions.steer">;
        await this.#manager.steer(p.sessionId, p.text);
        return null;
      }
      case "sessions.interrupt":
        await this.#manager.interrupt((params as Params<"sessions.interrupt">).sessionId);
        return null;
      case "sessions.respond": {
        const p = params as Params<"sessions.respond">;
        await this.#manager.respond(p.sessionId, p.requestId, p.answer);
        return null;
      }
      case "sessions.setMode": {
        const p = params as Params<"sessions.setMode">;
        await this.#manager.setPolicy(p.sessionId, { mode: p.mode, interaction: "default" });
        return this.#publish(p.sessionId);
      }
      case "sessions.rename": {
        const p = params as Params<"sessions.rename">;
        this.#session(p.sessionId);
        this.#store.updateSession(p.sessionId, { title: p.title });
        return this.#publish(p.sessionId);
      }
      case "sessions.changes":
        return this.#changes((params as Params<"sessions.changes">).sessionId);
      case "sessions.land":
        return this.#land(params as Params<"sessions.land">);
      case "sessions.discard":
        return this.#discard((params as Params<"sessions.discard">).sessionId);
      case "sessions.revert":
        return this.#revert(params as Params<"sessions.revert">);
      case "sessions.openIn": {
        const p = params as Params<"sessions.openIn">;
        const row = this.#open(p.sessionId);
        const target = (await (this.#openTargets ??= findOpenTargets())).find((candidate) => candidate.id === p.target);
        if (!target) throw new UserError("That app isn't installed.");
        await openIn(target, row.cwd).catch((error: Error) => {
          throw new UserError(error.message);
        });
        return null;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Views

  async #appState(): Promise<AppState> {
    this.#git ??= await (async () => {
      const version = (await gitVersion()) ?? null;
      const [major = 0, minor = 0] = (version ?? "0.0").split(".").map(Number);
      return { version, supported: major > MIN_GIT[0] || (major === MIN_GIT[0] && minor >= MIN_GIT[1]) };
    })();
    return {
      git: this.#git,
      agents: this.#agents.length > 0 ? this.#agents : await this.#refreshAgents(),
      projects: this.#projects(),
      sessions: this.#store.sessions().map((row) => this.#sessionView(row)),
      openTargets: (await (this.#openTargets ??= findOpenTargets())).map(({ id, label }) => ({ id, label })),
    };
  }

  #projects(): ProjectView[] {
    return this.#store.projects().map((project) => this.#projectView(project));
  }

  #projectView(project: { id: string; name: string; path: string }): ProjectView {
    return { id: project.id, name: project.name, path: project.path };
  }

  #sessionView(row: SessionRow): SessionView {
    const turns = this.#store.turns(row.id);
    const last = turns.at(-1);
    const live = this.#manager.isLive(row.id);
    const pending = live && this.#store.requests(row.id, "pending").length > 0;
    let status: DisplayStatus;
    if (row.outcome) status = "landed";
    else if (pending || row.status === "waiting") status = "needs-you";
    else if (row.status === "starting" || (live && (row.status === "running" || last?.status === "running"))) status = "working";
    else if (last?.status === "failed" || row.status === "error") status = "failed";
    else if (row.diff && row.diff.files > 0) status = "ready";
    else status = "idle";
    return {
      id: row.id,
      projectId: row.projectId,
      provider: row.provider,
      title: row.title,
      branch: row.branch,
      baseBranch: row.baseBranch,
      cwd: row.cwd,
      mode: row.policy.mode,
      model: row.model,
      status,
      agentStatus: row.status,
      diff: row.diff,
      outcome: row.outcome,
      lastFailure: last?.status === "failed" ? last.failure : null,
      turnStartedAt: last?.status === "running" ? last.startedAt : null,
      ...(row.outcome ? { overlaps: [], baseConflicts: [] } : this.#overlaps.state(row.id)),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  #detail(sessionId: string): SessionDetail {
    const row = this.#session(sessionId);
    const turns = this.#store.turns(sessionId);
    const plans: Record<string, ReturnType<Store["plan"]> & object> = {};
    for (const turn of turns) {
      const plan = this.#store.plan(sessionId, turn.id);
      if (plan) plans[turn.id] = plan;
    }
    return {
      session: this.#sessionView(row),
      turns: turns.map((turn) => ({
        id: turn.id,
        ordinal: turn.ordinal,
        status: turn.status,
        startedAt: turn.startedAt,
        endedAt: turn.endedAt,
        failure: turn.failure,
        usage: turn.usage,
        reverted: turn.reverted,
        revertible: Boolean(row.worktreePath && !row.outcome && turn.checkpoint && !turn.reverted),
      })),
      items: this.#store.items(sessionId),
      requests: this.#store.requests(sessionId),
      plans,
    };
  }

  #publish(sessionId: string): SessionView {
    const view = this.#sessionView(this.#session(sessionId));
    this.#emit({ type: "session", session: view });
    return view;
  }

  // ---------------------------------------------------------------------------
  // Agents

  #provider(agentId: string): AgentProvider {
    const provider = this.options.providers.find((candidate) => candidate.id === agentId);
    if (!provider) throw new UserError(`No agent "${agentId}".`);
    return provider;
  }

  #refreshAgents(force = false): Promise<AgentView[]> {
    if (this.#agentsLoading && !force) return this.#agentsLoading;
    const loading = Promise.all(
      this.options.providers.map(async (provider): Promise<AgentView> => {
        const status = await provider.status().catch(
          (error: Error): Awaited<ReturnType<AgentProvider["status"]>> => ({
            install: { kind: "not-installed", installHint: error.message },
          }),
        );
        const capabilities = status.install.kind === "installed" ? await provider.capabilities().catch(() => null) : null;
        return { id: provider.id, label: provider.label, status, capabilities };
      }),
    ).then((agents) => {
      this.#agents = agents;
      this.#emit({ type: "agents", agents });
      return agents;
    });
    this.#agentsLoading = loading;
    return loading;
  }

  async #login(params: Params<"agents.login">): Promise<LoginStart> {
    const provider = this.#provider(params.agentId);
    const flow = await provider.auth.login(params.methodId);
    const finished = async () => {
      const agents = await this.#refreshAgents(true);
      const auth = agents.find((agent) => agent.id === provider.id)?.status.auth;
      if (auth) this.#emit({ type: "login.finished", agentId: provider.id, auth });
    };
    if (flow.kind === "terminal") {
      const terminalId = await this.#terminals.open(flow.command, { cols: params.cols ?? 80, rows: params.rows ?? 24 });
      const off = this.#terminals.subscribe((event) => {
        if (event.type === "exit" && event.id === terminalId) {
          off();
          void finished();
        }
      });
      return { kind: "terminal", terminalId };
    }
    void flow.done.then(finished, finished);
    const [url, userCode] = await Promise.all([flow.url, flow.userCode]);
    return { kind: "browser", url: url ?? null, userCode: userCode ?? null };
  }

  // ---------------------------------------------------------------------------
  // Sessions

  #session(sessionId: string): SessionRow {
    const row = this.#store.session(sessionId);
    if (!row) throw new UserError("That session no longer exists.");
    return row;
  }

  /** Throws unless the session can still take turns. */
  #open(sessionId: string): SessionRow {
    const row = this.#session(sessionId);
    if (row.outcome) throw new UserError(`This session was ${row.outcome === "merged" ? "landed" : "discarded"}. Start a new one.`);
    return row;
  }

  async #create(params: Params<"sessions.create">): Promise<SessionView> {
    this.#provider(params.provider);
    const row = await this.#manager
      .createSession({
        projectId: params.projectId,
        provider: params.provider,
        title: titleFromPrompt(params.prompt),
        policy: { mode: params.mode as RuntimeMode, interaction: "default" },
        ...(params.model ? { model: params.model } : {}),
      })
      .catch((error: Error) => {
        throw new UserError(error.message);
      });
    this.#publish(row.id);
    void this.#manager.sendTurn(row.id, params.prompt).catch((error: Error) => {
      this.#store.updateSession(row.id, { status: "error" });
      this.#publish(row.id);
      this.#emit({
        type: "agent",
        sessionId: row.id,
        event: { type: "session.updated", status: "error", detail: error.message },
      });
    });
    return this.#sessionView(this.#session(row.id));
  }

  async #changes(sessionId: string): Promise<ChangesView> {
    const row = this.#session(sessionId);
    if (row.outcome) return { files: [], patch: "", unavailable: row.outcome === "merged" ? "landed" : "discarded" };
    if (!row.worktreePath || !row.baseCommit) return { files: [], patch: "", unavailable: "no-worktree" };
    const tree = await snapshotTree(row.worktreePath);
    const base = await diffBase({ worktree: row.worktreePath, baseCommit: row.baseCommit, baseBranch: row.baseBranch });
    const [files, full] = await Promise.all([changedFiles(row.worktreePath, base, tree), diffPatch(row.worktreePath, base, tree)]);
    const patch = full.length > MAX_PATCH_BYTES ? `${full.slice(0, MAX_PATCH_BYTES)}\n… diff truncated …\n` : full;
    return { files, patch };
  }

  async #refreshDiff(sessionId: string): Promise<void> {
    const row = this.#store.session(sessionId);
    if (!row?.worktreePath || !row.baseCommit || row.outcome) return;
    const project = this.#store.project(row.projectId);
    try {
      const head = await headCommit(row.worktreePath);
      const tree = await snapshotTree(row.worktreePath);
      const base = await diffBase({ worktree: row.worktreePath, baseCommit: row.baseCommit, baseBranch: row.baseBranch });
      const files = await changedFiles(row.worktreePath, base, tree);
      if (project) {
        this.#overlaps.update(
          {
            id: row.id,
            projectId: row.projectId,
            repo: project.path,
            worktree: row.worktreePath,
            baseCommit: row.baseCommit,
            baseBranch: row.baseBranch,
          },
          { tree, head },
          files.map((file) => file.path),
        );
      }
      this.#store.updateSession(sessionId, {
        diff: {
          files: files.length,
          added: files.reduce((sum, file) => sum + file.added, 0),
          removed: files.reduce((sum, file) => sum + file.removed, 0),
        },
      });
      this.#publish(sessionId);
    } catch {
      // The worktree is gone or busy; the next turn tries again.
    }
  }

  async #land(params: Params<"sessions.land">): Promise<SessionView> {
    const row = this.#open(params.sessionId);
    const project = this.#store.project(row.projectId);
    if (!project || !row.worktreePath || !row.branch) throw new UserError("This session has no worktree to land.");
    if (!row.baseBranch) throw new UserError("This session didn't start from a branch, so there's nowhere to land it.");
    if (this.#sessionView(row).status === "working") throw new UserError("Stop the agent before landing.");
    await this.#manager.stop(row.id);
    let commit: string;
    try {
      commit = await landSquash({ repo: project.path, worktree: row.worktreePath, baseBranch: row.baseBranch, message: params.message });
    } catch (error) {
      if (error instanceof LandError) throw new UserError(error.message, error.reason);
      throw error;
    }
    this.#closeShells(row.id);
    await removeWorktree({ repo: project.path, worktree: { path: row.worktreePath, branch: row.branch } });
    await deleteRefs(project.path, `refs/harness/checkpoints/${row.id}/`).catch(() => undefined);
    this.#store.updateSession(row.id, { outcome: "merged", landedCommit: commit, status: "stopped" });
    this.#overlaps.remove(row.id);
    // The base branch moved: the other sessions may now conflict with it.
    this.#overlaps.schedule(row.projectId);
    return this.#publish(row.id);
  }

  async #discard(sessionId: string): Promise<SessionView> {
    const row = this.#open(sessionId);
    const project = this.#store.project(row.projectId);
    await this.#manager.stop(row.id);
    this.#closeShells(row.id);
    if (project && row.worktreePath && row.branch) {
      await removeWorktree({ repo: project.path, worktree: { path: row.worktreePath, branch: row.branch } });
      await deleteRefs(project.path, `refs/harness/checkpoints/${row.id}/`).catch(() => undefined);
    }
    this.#store.updateSession(row.id, { outcome: "discarded", status: "stopped" });
    this.#overlaps.remove(row.id);
    return this.#publish(row.id);
  }

  async #revert(params: Params<"sessions.revert">): Promise<SessionView> {
    this.#open(params.sessionId);
    if (this.#sessionView(this.#session(params.sessionId)).status === "working") throw new UserError("Stop the agent before reverting.");
    await this.#manager.revert(params.sessionId, params.turnId).catch((error: Error) => {
      throw new UserError(error.message);
    });
    await this.#refreshDiff(params.sessionId);
    return this.#publish(params.sessionId);
  }

  /** Measures every open session's changes, as on startup, so overlaps are known before any turn. */
  async #refreshAllDiffs(): Promise<void> {
    for (const row of this.#store.sessions()) {
      if (!row.outcome && row.worktreePath) await this.#refreshDiff(row.id);
    }
  }

  async #openShell(params: Params<"terminal.open">): Promise<{ terminalId: string }> {
    const row = this.#open(params.sessionId);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined && !/^(ELECTRON_|TERM_|ITERM_|WARP_|GHOSTTY_|KITTY_|VSCODE_|ALACRITTY_)/.test(entry[0]) && entry[0] !== "COLORTERM",
      ),
    );
    env.PATH = await loginShellPath();
    // Whatever terminal launched Harness isn't this one: its session restore and
    // shell integration would misfire here.
    Object.assign(env, { TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "Harness" });
    const shell = process.env.SHELL || "/bin/zsh";
    const terminalId = await this.#terminals.open({ file: shell, args: ["-l"], env, cwd: row.cwd }, { cols: params.cols, rows: params.rows });
    let shells = this.#shells.get(row.id);
    if (!shells) this.#shells.set(row.id, (shells = new Set()));
    shells.add(terminalId);
    const off = this.#terminals.subscribe((event) => {
      if (event.type === "exit" && event.id === terminalId) {
        off();
        this.#shells.get(row.id)?.delete(terminalId);
      }
    });
    return { terminalId };
  }

  #closeShells(sessionId: string): void {
    for (const terminalId of this.#shells.get(sessionId) ?? []) this.#terminals.close(terminalId);
    this.#shells.delete(sessionId);
  }

  // ---------------------------------------------------------------------------

  #onAgentEvent(sessionId: string, event: AgentEvent): void {
    this.#emit({ type: "agent", sessionId, event });
    switch (event.type) {
      case "session.updated":
      case "turn.started":
      case "request.updated":
        this.#publish(sessionId);
        break;
      case "turn.ended":
        this.#publish(sessionId);
        void this.#refreshDiff(sessionId);
        break;
      case "item.updated":
        // A finished file change moves the diff; refresh it without waiting for the turn to end.
        if (event.item.kind === "file-change" && event.item.status === "completed") void this.#refreshDiff(sessionId);
        break;
      default:
        break;
    }
  }

  #emit(event: DaemonEvent): void {
    for (const listener of this.#listeners) listener(event);
  }
}
