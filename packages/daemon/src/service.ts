import { randomUUID } from "node:crypto";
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
  GitHubStatus,
  InstructionsView,
  LoginStart,
  Method,
  Params,
  ProjectView,
  Result,
  SessionDetail,
  SessionView,
} from "./api.ts";
import { findOpenTargets, openIn } from "./apps.ts";
import {
  changedFiles,
  commitWorktree,
  deleteRefs,
  diffBase,
  diffPatch,
  gitVersion,
  headCommit,
  landSquash,
  LandError,
  pushBranch,
  pushRemote,
  removeWorktree,
  snapshotTree,
} from "./git.ts";
import { GhCli, type GitHubCli } from "./github.ts";
import { readInstructions, saveInstructions, type InstructionReader } from "./instructions.ts";
import { OverlapTracker } from "./overlaps.ts";
import { SessionManager } from "./sessions.ts";
import { Store, type SessionRow } from "./store.ts";
import { Terminals } from "./terminals.ts";

const MIN_GIT = [2, 38] as const;
const MAX_PATCH_BYTES = 2 * 1024 * 1024;
/** How much of another session's diff an agent is given as context. */
const MAX_CONTEXT_PATCH = 60_000;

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
  "sessions.createGroup": z.object({
    projectId: id,
    attempts: z.array(z.object({ provider: id, model: z.string().max(200).optional() })).min(2).max(4),
    mode,
    prompt: z.string().trim().min(1).max(200_000),
    contextFrom: z.array(id).max(5).optional(),
  }),
  "github.status": z.object({ projectId: id }),
  "sessions.openPr": z.object({
    sessionId: id,
    title: z.string().trim().min(1).max(250),
    body: z.string().max(60_000),
    draft: z.boolean(),
  }),
  "sessions.pushPr": z.object({ sessionId: id, message: z.string().trim().min(1).max(20_000) }),
  "sessions.refreshPr": z.object({ sessionId: id }),
  "instructions.read": z.object({ projectId: id }),
  "instructions.save": z.object({ projectId: id, content: z.string().max(200_000), commit: z.boolean() }),
  "sessions.create": z.object({
    projectId: id,
    provider: id,
    model: z.string().max(200).optional(),
    mode,
    prompt: z.string().trim().min(1).max(200_000),
    contextFrom: z.array(id).max(5).optional(),
  }),
  "sessions.detail": z.object({ sessionId: id }),
  "sessions.send": z.object({ sessionId: id, text: z.string().trim().min(1).max(200_000), contextFrom: z.array(id).max(5).optional() }),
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
  /** Pull requests go through this; the user's own `gh` by default. */
  readonly github?: GitHubCli;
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
  readonly #github: GitHubCli;
  /** Each open session's worktree tree as last measured, to tell whether a pull request is behind it. */
  readonly #trees = new Map<string, string>();

  private constructor(
    private readonly options: DaemonOptions,
    store: Store,
  ) {
    this.#store = store;
    this.#github = options.github ?? new GhCli();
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
    void service.#refreshAllDiffs().then(() => service.#refreshPullRequests());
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
      case "sessions.createGroup":
        return this.#createGroup(params as Params<"sessions.createGroup">);
      case "github.status":
        return this.#githubStatus((params as Params<"github.status">).projectId);
      case "sessions.openPr":
        return this.#openPr(params as Params<"sessions.openPr">);
      case "sessions.pushPr":
        return this.#pushPr(params as Params<"sessions.pushPr">);
      case "sessions.refreshPr":
        return this.#refreshPr((params as Params<"sessions.refreshPr">).sessionId, true);
      case "instructions.read":
        return this.#instructions((params as Params<"instructions.read">).projectId);
      case "instructions.save": {
        const p = params as Params<"instructions.save">;
        const project = this.#project(p.projectId);
        await saveInstructions(project.path, this.#instructionReaders(), { content: p.content, commit: p.commit }).catch((error: Error) => {
          throw new UserError(error.message);
        });
        return this.#instructions(p.projectId);
      }
      case "sessions.detail":
        return this.#detail((params as Params<"sessions.detail">).sessionId);
      case "sessions.send": {
        const p = params as Params<"sessions.send">;
        this.#open(p.sessionId);
        await this.#manager.sendTurn(p.sessionId, p.text, await this.#contextNote(p.contextFrom, p.sessionId));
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
      ...(row.outcome ? { overlaps: [], baseConflicts: [] } : this.#overlapState(row)),
      groupId: row.groupId,
      pr: row.pr
        ? {
            number: row.pr.number,
            url: row.pr.url,
            state: row.pr.state,
            unpushed: !row.outcome && this.#trees.has(row.id) && this.#trees.get(row.id) !== row.pr.pushedTree,
          }
        : null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /** Overlaps with other sessions, except attempts at the same task: those are meant to overlap. */
  #overlapState(row: SessionRow): Pick<SessionView, "overlaps" | "baseConflicts"> {
    const state = this.#overlaps.state(row.id);
    if (!row.groupId) return state;
    return { ...state, overlaps: state.overlaps.filter((overlap) => this.#store.session(overlap.sessionId)?.groupId !== row.groupId) };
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
        return {
          id: provider.id,
          label: provider.label,
          status,
          capabilities,
          optional: provider.optional ?? false,
          installUrl: provider.installUrl ?? null,
          instructionsFile: provider.instructionsFile ?? null,
        };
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
    const context = await this.#contextNote(params.contextFrom);
    const row = await this.#startSession({
      projectId: params.projectId,
      provider: params.provider,
      mode: params.mode,
      prompt: params.prompt,
      ...(params.model ? { model: params.model } : {}),
    });
    this.#firstTurn(row.id, params.prompt, context);
    return this.#sessionView(this.#session(row.id));
  }

  /**
   * One task, several agents: each attempt gets its own worktree and branch from
   * the same base commit, and the same prompt, so their results compare fairly.
   */
  async #createGroup(params: Params<"sessions.createGroup">): Promise<SessionView[]> {
    for (const attempt of params.attempts) this.#provider(attempt.provider);
    const context = await this.#contextNote(params.contextFrom);
    const groupId = randomUUID();
    const rows: SessionRow[] = [];
    try {
      for (const [index, attempt] of params.attempts.entries()) {
        const label = this.#provider(attempt.provider).label;
        const twin = params.attempts.findIndex((other, at) => at !== index && other.provider === attempt.provider) >= 0;
        rows.push(
          await this.#startSession({
            projectId: params.projectId,
            provider: attempt.provider,
            mode: params.mode,
            prompt: params.prompt,
            groupId,
            branchSuffix: twin ? `${label} ${attempt.model ?? index + 1}` : label,
            ...(attempt.model ? { model: attempt.model } : {}),
          }),
        );
      }
    } catch (error) {
      // All or nothing: a half-started comparison isn't one.
      for (const row of rows) await this.#discard(row.id).catch(() => undefined);
      throw error;
    }
    for (const row of rows) this.#firstTurn(row.id, params.prompt, context);
    return rows.map((row) => this.#sessionView(this.#session(row.id)));
  }

  async #startSession(input: {
    projectId: string;
    provider: string;
    model?: string;
    mode: RuntimeMode;
    prompt: string;
    groupId?: string;
    branchSuffix?: string;
  }): Promise<SessionRow> {
    this.#provider(input.provider);
    const row = await this.#manager
      .createSession({
        projectId: input.projectId,
        provider: input.provider,
        title: titleFromPrompt(input.prompt),
        policy: { mode: input.mode, interaction: "default" },
        ...(input.model ? { model: input.model } : {}),
        ...(input.groupId ? { groupId: input.groupId } : {}),
        ...(input.branchSuffix ? { branchSuffix: input.branchSuffix } : {}),
      })
      .catch((error: Error) => {
        throw new UserError(error.message);
      });
    this.#publish(row.id);
    return row;
  }

  #firstTurn(sessionId: string, prompt: string, context: string | undefined): void {
    void this.#manager.sendTurn(sessionId, prompt, context).catch((error: Error) => {
      this.#store.updateSession(sessionId, { status: "error" });
      this.#publish(sessionId);
      this.#emit({
        type: "agent",
        sessionId,
        event: { type: "session.updated", status: "error", detail: error.message },
      });
    });
  }

  /**
   * What other sessions did, for an agent to read with a prompt: each one's
   * task, its last summary and its diff. Read now, so later changes there
   * don't leak in.
   */
  async #contextNote(sessionIds: ReadonlyArray<string> | undefined, self?: string): Promise<string | undefined> {
    if (!sessionIds?.length) return undefined;
    const parts: string[] = [];
    for (const sessionId of new Set(sessionIds)) {
      if (sessionId === self) continue;
      const row = this.#session(sessionId);
      const items = this.#store.items(sessionId);
      const task = items.find((item) => item.kind === "user-message");
      const summary = items.findLast((item) => item.kind === "agent-message");
      const changes = await this.#changes(sessionId).catch(() => undefined);
      const full = changes?.patch.trim() ?? "";
      const patch = full.length > MAX_CONTEXT_PATCH ? `${full.slice(0, MAX_CONTEXT_PATCH)}\n… diff truncated …` : full;
      parts.push(
        [
          `<session title="${row.title.replace(/"/g, "'")}" agent="${this.#provider(row.provider).label}"${row.branch ? ` branch="${row.branch}"` : ""}>`,
          task?.kind === "user-message" ? `Task:\n${task.text.trim().slice(0, 4000)}` : "",
          summary?.kind === "agent-message" ? `Its last message:\n${summary.text.trim().slice(0, 8000)}` : "",
          patch ? `Its changes:\n\`\`\`diff\n${patch}\n\`\`\`` : "Its changes: none on disk.",
          "</session>",
        ]
          .filter(Boolean)
          .join("\n\n"),
      );
    }
    if (parts.length === 0) return undefined;
    return `The user attached work from other sessions in this app for you to use. It is for reference: those sessions work on their own branches, so their changes are not in your files.\n\n${parts.join("\n\n")}`;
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
      this.#trees.set(sessionId, tree);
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
    this.#trees.delete(row.id);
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
    this.#trees.delete(row.id);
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

  // ---------------------------------------------------------------------------
  // Pull requests

  #project(projectId: string) {
    const project = this.#store.project(projectId);
    if (!project) throw new UserError("That repository is no longer open in Harness.");
    return project;
  }

  async #githubStatus(projectId: string): Promise<GitHubStatus> {
    const project = this.#project(projectId);
    const status = await this.#github.status();
    if (status.kind !== "ready") return status;
    return (await this.#github.repository(project.path)) ? status : { kind: "no-remote" };
  }

  /** A session that can be pushed: open, on a branch of its own, and not mid-turn. */
  #pushable(sessionId: string) {
    const row = this.#open(sessionId);
    const project = this.#project(row.projectId);
    if (!row.worktreePath || !row.branch) throw new UserError("This session works in your checkout directly, so it has no branch to push.");
    if (this.#sessionView(row).status === "working") throw new UserError("Wait for the agent to finish, or stop it, before pushing.");
    return { row, project, worktree: row.worktreePath, branch: row.branch };
  }

  async #openPr(params: Params<"sessions.openPr">): Promise<SessionView> {
    const { row, project, worktree, branch } = this.#pushable(params.sessionId);
    if (row.pr && row.pr.state !== "closed") throw new UserError(`This session already has pull request #${row.pr.number}.`);
    if (!row.baseBranch) throw new UserError("This session didn't start from a branch, so there's nothing to open a pull request against.");
    const status = await this.#githubStatus(row.projectId);
    if (status.kind === "missing") throw new UserError("Install the GitHub CLI (gh) to open pull requests.", "gh-missing");
    if (status.kind === "signed-out") throw new UserError("Sign in to the GitHub CLI first: run gh auth login in a terminal.", "gh-signed-out");
    if (status.kind === "no-remote") throw new UserError("This repository isn't on GitHub, so there's nowhere to open a pull request.", "no-remote");
    const remote = await pushRemote(project.path);
    if (!remote) throw new UserError("This repository has no remote to push to.", "no-remote");
    try {
      const commit = await commitWorktree(worktree, params.title);
      await pushBranch(worktree, remote, branch);
      const tree = await snapshotTree(worktree);
      const pr = await this.#github.createPullRequest(worktree, {
        base: row.baseBranch,
        head: branch,
        title: params.title,
        body: params.body,
        draft: params.draft,
      });
      this.#store.updateSession(row.id, { pr: { ...pr, pushedCommit: commit, pushedTree: tree } });
      this.#trees.set(row.id, tree);
    } catch (error) {
      throw new UserError((error as Error).message);
    }
    return this.#publish(row.id);
  }

  async #pushPr(params: Params<"sessions.pushPr">): Promise<SessionView> {
    const { row, project, worktree, branch } = this.#pushable(params.sessionId);
    if (!row.pr) throw new UserError("This session has no pull request yet.");
    const remote = await pushRemote(project.path);
    if (!remote) throw new UserError("This repository has no remote to push to.");
    try {
      const commit = await commitWorktree(worktree, params.message);
      await pushBranch(worktree, remote, branch);
      const tree = await snapshotTree(worktree);
      this.#store.updateSession(row.id, { pr: { ...row.pr, pushedCommit: commit, pushedTree: tree } });
      this.#trees.set(row.id, tree);
    } catch (error) {
      throw new UserError((error as Error).message);
    }
    return this.#refreshPr(row.id, false);
  }

  /**
   * Reads the pull request's state from GitHub. Once it's merged, and nothing
   * in the worktree is left unpushed, the session is done: its worktree goes,
   * as after landing. Anything unpushed keeps it open for the user to decide.
   */
  async #refreshPr(sessionId: string, loud: boolean): Promise<SessionView> {
    const row = this.#session(sessionId);
    if (!row.pr) return this.#sessionView(row);
    let state: SessionRow["pr"] & object;
    try {
      const info = await this.#github.pullRequest(row.worktreePath ?? this.#project(row.projectId).path, row.pr.number);
      state = { ...row.pr, state: info.state, url: info.url };
    } catch (error) {
      if (loud) throw new UserError((error as Error).message);
      return this.#sessionView(row);
    }
    this.#store.updateSession(row.id, { pr: state });
    if (state.state === "merged" && !row.outcome && row.worktreePath && row.branch) {
      const tree = await snapshotTree(row.worktreePath).catch(() => undefined);
      if (tree === state.pushedTree && this.#sessionView(this.#session(row.id)).status !== "working") {
        const project = this.#store.project(row.projectId);
        await this.#manager.stop(row.id);
        this.#closeShells(row.id);
        if (project) {
          await removeWorktree({ repo: project.path, worktree: { path: row.worktreePath, branch: row.branch } });
          await deleteRefs(project.path, `refs/harness/checkpoints/${row.id}/`).catch(() => undefined);
        }
        this.#store.updateSession(row.id, { outcome: "merged", status: "stopped" });
        this.#overlaps.remove(row.id);
        this.#trees.delete(row.id);
      }
    }
    return this.#publish(row.id);
  }

  async #refreshPullRequests(): Promise<void> {
    for (const row of this.#store.sessions()) {
      if (row.pr && !row.outcome && (row.pr.state === "open" || row.pr.state === "draft")) await this.#refreshPr(row.id, false);
    }
  }

  // ---------------------------------------------------------------------------
  // Project instructions

  /** Agents whose instruction files count: built-in ones, and extra ones only once installed. */
  #instructionReaders(): InstructionReader[] {
    const installed = (id: string) => this.#agents.find((agent) => agent.id === id)?.status.install.kind === "installed";
    return this.options.providers.flatMap((provider) =>
      provider.instructionsFile && (!provider.optional || installed(provider.id))
        ? [{ id: provider.id, label: provider.label, file: provider.instructionsFile }]
        : [],
    );
  }

  async #instructions(projectId: string): Promise<InstructionsView> {
    const project = this.#project(projectId);
    if (this.#agents.length === 0) await this.#refreshAgents();
    return { projectId, ...(await readInstructions(project.path, this.#instructionReaders())) };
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
