import Database from "better-sqlite3";

import type {
  AgentEvent,
  AgentRequest,
  Failure,
  PlanStep,
  RuntimePolicy,
  SessionStatus,
  TurnEndStatus,
  TurnItem,
  Usage,
} from "@harness/protocol";

export interface ProjectRow {
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly setupCommand: string | null;
  readonly createdAt: number;
}

export interface SessionRow {
  readonly id: string;
  readonly projectId: string;
  readonly provider: string;
  readonly nativeId: string | null;
  readonly title: string;
  readonly cwd: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly baseCommit: string | null;
  readonly baseBranch: string | null;
  readonly policy: RuntimePolicy;
  readonly model: string | null;
  readonly status: SessionStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TurnRow {
  readonly id: string;
  readonly sessionId: string;
  readonly ordinal: number;
  readonly status: TurnEndStatus | "running";
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly failure: Failure | null;
  readonly checkpoint: string | null;
  readonly usage: Usage | null;
}

const MIGRATIONS: ReadonlyArray<string> = [
  `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    setup_command TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    provider TEXT NOT NULL,
    native_id TEXT,
    title TEXT NOT NULL,
    cwd TEXT NOT NULL,
    worktree_path TEXT,
    branch TEXT,
    base_commit TEXT,
    base_branch TEXT,
    policy TEXT NOT NULL,
    model TEXT,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE turns (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    ordinal INTEGER NOT NULL,
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    failure TEXT,
    checkpoint TEXT,
    usage TEXT
  );
  CREATE INDEX turns_by_session ON turns(session_id, ordinal);
  CREATE TABLE items (
    id TEXT NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    turn_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (session_id, id)
  );
  CREATE INDEX items_by_turn ON items(session_id, turn_id, seq);
  CREATE TABLE requests (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    turn_id TEXT NOT NULL,
    status TEXT NOT NULL,
    body TEXT NOT NULL
  );
  CREATE TABLE plans (
    session_id TEXT NOT NULL REFERENCES sessions(id),
    turn_id TEXT NOT NULL,
    steps TEXT NOT NULL,
    PRIMARY KEY (session_id, turn_id)
  );
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    type TEXT NOT NULL,
    body TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX events_by_session ON events(session_id, seq);
  `,
];

/** How many saved events to keep per session. Projections, not the log, are the source of truth. */
const EVENT_LOG_LIMIT = 5_000;

/**
 * Saved state. Each saved event is applied to the projections (sessions,
 * turns, items, requests, plans) and appended to a bounded log in one
 * transaction. Live-only events (`output.delta`) are never saved.
 */
export class Store {
  readonly #db: Database.Database;
  #seq = 0;

  constructor(path: string) {
    this.#db = new Database(path);
    this.#db.pragma("journal_mode = WAL");
    this.#db.pragma("foreign_keys = ON");
    this.#db.pragma("synchronous = NORMAL");
    this.#migrate();
    this.#seq = (this.#db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM items").get() as { seq: number }).seq;
  }

  close(): void {
    this.#db.close();
  }

  #migrate(): void {
    const version = this.#db.pragma("user_version", { simple: true }) as number;
    for (let index = version; index < MIGRATIONS.length; index++) {
      this.#db.transaction(() => {
        this.#db.exec(MIGRATIONS[index] as string);
        this.#db.pragma(`user_version = ${index + 1}`);
      })();
    }
  }

  // ---------------------------------------------------------------------------
  // Projects and sessions

  addProject(project: Omit<ProjectRow, "createdAt">): ProjectRow {
    const row = { ...project, createdAt: Date.now() };
    this.#db
      .prepare("INSERT INTO projects (id, path, name, setup_command, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(row.id, row.path, row.name, row.setupCommand, row.createdAt);
    return row;
  }

  project(id: string): ProjectRow | undefined {
    const row = this.#db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row && projectFromRow(row);
  }

  projectByPath(path: string): ProjectRow | undefined {
    const row = this.#db.prepare("SELECT * FROM projects WHERE path = ?").get(path) as Record<string, unknown> | undefined;
    return row && projectFromRow(row);
  }

  projects(): ProjectRow[] {
    return (this.#db.prepare("SELECT * FROM projects ORDER BY created_at").all() as Record<string, unknown>[]).map(projectFromRow);
  }

  addSession(session: Omit<SessionRow, "createdAt" | "updatedAt" | "status">): SessionRow {
    const now = Date.now();
    const row: SessionRow = { ...session, status: "starting", createdAt: now, updatedAt: now };
    this.#db
      .prepare(
        `INSERT INTO sessions (id, project_id, provider, native_id, title, cwd, worktree_path, branch, base_commit,
           base_branch, policy, model, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.projectId,
        row.provider,
        row.nativeId,
        row.title,
        row.cwd,
        row.worktreePath,
        row.branch,
        row.baseCommit,
        row.baseBranch,
        JSON.stringify(row.policy),
        row.model,
        row.status,
        row.createdAt,
        row.updatedAt,
      );
    return row;
  }

  session(id: string): SessionRow | undefined {
    const row = this.#db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row && sessionFromRow(row);
  }

  sessions(projectId?: string): SessionRow[] {
    const rows = projectId
      ? this.#db.prepare("SELECT * FROM sessions WHERE project_id = ? ORDER BY created_at").all(projectId)
      : this.#db.prepare("SELECT * FROM sessions ORDER BY created_at").all();
    return (rows as Record<string, unknown>[]).map(sessionFromRow);
  }

  updateSession(id: string, fields: Partial<Pick<SessionRow, "nativeId" | "status" | "title" | "policy" | "model">>): void {
    const sets: string[] = [];
    const values: unknown[] = [];
    const columns: Record<string, string> = { nativeId: "native_id", status: "status", title: "title", policy: "policy", model: "model" };
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      sets.push(`${columns[key]} = ?`);
      values.push(key === "policy" ? JSON.stringify(value) : value);
    }
    if (sets.length === 0) return;
    this.#db.prepare(`UPDATE sessions SET ${sets.join(", ")}, updated_at = ? WHERE id = ?`).run(...values, Date.now(), id);
  }

  // ---------------------------------------------------------------------------
  // Turns, items, requests

  turns(sessionId: string): TurnRow[] {
    return (
      this.#db.prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY ordinal").all(sessionId) as Record<string, unknown>[]
    ).map(turnFromRow);
  }

  items(sessionId: string, turnId?: string): TurnItem[] {
    const rows = turnId
      ? this.#db.prepare("SELECT body FROM items WHERE session_id = ? AND turn_id = ? ORDER BY seq").all(sessionId, turnId)
      : this.#db.prepare("SELECT body FROM items WHERE session_id = ? ORDER BY seq").all(sessionId);
    return (rows as { body: string }[]).map((row) => JSON.parse(row.body) as TurnItem);
  }

  requests(sessionId: string, status?: AgentRequest["status"]): AgentRequest[] {
    const rows = status
      ? this.#db.prepare("SELECT body FROM requests WHERE session_id = ? AND status = ?").all(sessionId, status)
      : this.#db.prepare("SELECT body FROM requests WHERE session_id = ?").all(sessionId);
    return (rows as { body: string }[]).map((row) => JSON.parse(row.body) as AgentRequest);
  }

  plan(sessionId: string, turnId: string): PlanStep[] | undefined {
    const row = this.#db.prepare("SELECT steps FROM plans WHERE session_id = ? AND turn_id = ?").get(sessionId, turnId) as
      | { steps: string }
      | undefined;
    return row && (JSON.parse(row.steps) as PlanStep[]);
  }

  setCheckpoint(turnId: string, checkpoint: string): void {
    this.#db.prepare("UPDATE turns SET checkpoint = ? WHERE id = ?").run(checkpoint, turnId);
  }

  /** Saved events for a session, oldest first, after `afterSeq`. */
  events(sessionId: string, afterSeq = 0): Array<{ seq: number; event: AgentEvent; at: number }> {
    return (
      this.#db
        .prepare("SELECT seq, body, at FROM events WHERE session_id = ? AND seq > ? ORDER BY seq")
        .all(sessionId, afterSeq) as Array<{ seq: number; body: string; at: number }>
    ).map((row) => ({ seq: row.seq, event: JSON.parse(row.body) as AgentEvent, at: row.at }));
  }

  /** Applies one agent event. Returns false for events that are not saved. */
  apply(sessionId: string, event: AgentEvent): boolean {
    if (event.type === "output.delta") return false;
    const now = Date.now();
    this.#db.transaction(() => {
      switch (event.type) {
        case "session.updated":
          this.updateSession(sessionId, {
            status: event.status,
            ...(event.nativeId ? { nativeId: event.nativeId } : {}),
          });
          break;
        case "turn.started": {
          const ordinal =
            (this.#db.prepare("SELECT COALESCE(MAX(ordinal), 0) AS n FROM turns WHERE session_id = ?").get(sessionId) as { n: number })
              .n + 1;
          this.#db
            .prepare("INSERT OR IGNORE INTO turns (id, session_id, ordinal, status, started_at) VALUES (?, ?, ?, 'running', ?)")
            .run(event.turnId, sessionId, ordinal, now);
          break;
        }
        case "turn.ended":
          this.#db
            .prepare("UPDATE turns SET status = ?, ended_at = ?, failure = ? WHERE id = ?")
            .run(event.status, now, event.failure ? JSON.stringify(event.failure) : null, event.turnId);
          break;
        case "item.updated":
          this.#db
            .prepare(
              `INSERT INTO items (id, session_id, turn_id, seq, kind, status, body) VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (session_id, id) DO UPDATE SET status = excluded.status, body = excluded.body`,
            )
            .run(event.item.id, sessionId, event.item.turnId, ++this.#seq, event.item.kind, event.item.status, JSON.stringify(event.item));
          break;
        case "request.updated":
          this.#db
            .prepare(
              `INSERT INTO requests (id, session_id, turn_id, status, body) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT (id) DO UPDATE SET status = excluded.status, body = excluded.body`,
            )
            .run(event.request.id, sessionId, event.request.turnId, event.request.status, JSON.stringify(event.request));
          break;
        case "plan.updated":
          this.#db
            .prepare(
              `INSERT INTO plans (session_id, turn_id, steps) VALUES (?, ?, ?)
               ON CONFLICT (session_id, turn_id) DO UPDATE SET steps = excluded.steps`,
            )
            .run(sessionId, event.turnId, JSON.stringify(event.steps));
          break;
        case "usage.updated":
          this.#db.prepare("UPDATE turns SET usage = ? WHERE id = ?").run(JSON.stringify(event.usage), event.turnId);
          break;
        case "raw":
          break;
      }
      this.#db
        .prepare("INSERT INTO events (session_id, type, body, at) VALUES (?, ?, ?, ?)")
        .run(sessionId, event.type, JSON.stringify(event), now);
      this.#db
        .prepare(
          `DELETE FROM events WHERE session_id = ? AND seq <= (
             SELECT seq FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)`,
        )
        .run(sessionId, sessionId, EVENT_LOG_LIMIT);
    })();
    return true;
  }

  /**
   * After a restart: turns left running and requests left pending belong to
   * agent processes that are gone. They are settled as interrupted and
   * cancelled, so nothing shows as working when it isn't.
   */
  settleAfterRestart(): number {
    const now = Date.now();
    let settled = 0;
    this.#db.transaction(() => {
      const failure = JSON.stringify({ kind: "process-exit", message: "Harness restarted while this turn was running." });
      settled = this.#db
        .prepare("UPDATE turns SET status = 'interrupted', ended_at = ?, failure = ? WHERE status = 'running'")
        .run(now, failure).changes;
      for (const row of this.#db.prepare("SELECT id, body FROM requests WHERE status = 'pending'").all() as Array<{ id: string; body: string }>) {
        const body = { ...(JSON.parse(row.body) as AgentRequest), status: "cancelled" };
        this.#db.prepare("UPDATE requests SET status = 'cancelled', body = ? WHERE id = ?").run(JSON.stringify(body), row.id);
      }
      for (const row of this.#db.prepare("SELECT session_id, id, body FROM items WHERE status = 'in-progress'").all() as Array<{
        session_id: string;
        id: string;
        body: string;
      }>) {
        const item = JSON.parse(row.body) as TurnItem;
        const status = item.kind === "agent-message" || item.kind === "reasoning" ? "completed" : "failed";
        this.#db
          .prepare("UPDATE items SET status = ?, body = ? WHERE session_id = ? AND id = ?")
          .run(status, JSON.stringify({ ...item, status }), row.session_id, row.id);
      }
      this.#db
        .prepare("UPDATE sessions SET status = 'stopped', updated_at = ? WHERE status NOT IN ('stopped', 'error')")
        .run(now);
    })();
    return settled;
  }
}

function projectFromRow(row: Record<string, unknown>): ProjectRow {
  return {
    id: row.id as string,
    path: row.path as string,
    name: row.name as string,
    setupCommand: (row.setup_command as string | null) ?? null,
    createdAt: row.created_at as number,
  };
}

function sessionFromRow(row: Record<string, unknown>): SessionRow {
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    provider: row.provider as string,
    nativeId: (row.native_id as string | null) ?? null,
    title: row.title as string,
    cwd: row.cwd as string,
    worktreePath: (row.worktree_path as string | null) ?? null,
    branch: (row.branch as string | null) ?? null,
    baseCommit: (row.base_commit as string | null) ?? null,
    baseBranch: (row.base_branch as string | null) ?? null,
    policy: JSON.parse(row.policy as string) as RuntimePolicy,
    model: (row.model as string | null) ?? null,
    status: row.status as SessionStatus,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
}

function turnFromRow(row: Record<string, unknown>): TurnRow {
  return {
    id: row.id as string,
    sessionId: row.session_id as string,
    ordinal: row.ordinal as number,
    status: row.status as TurnRow["status"],
    startedAt: row.started_at as number,
    endedAt: (row.ended_at as number | null) ?? null,
    failure: row.failure ? (JSON.parse(row.failure as string) as Failure) : null,
    checkpoint: (row.checkpoint as string | null) ?? null,
    usage: row.usage ? (JSON.parse(row.usage as string) as Usage) : null,
  };
}
