import type { OverlapView as Overlap } from "./api.ts";
import { branchTip, mergeConflicts, snapshotCommit } from "./git.ts";

export interface OverlapState {
  readonly overlaps: Overlap[];
  /** The base branch moved since the session started and now conflicts in these files. */
  readonly baseConflicts: string[];
}

/** What the tracker needs to know about a session. */
export interface TrackedSession {
  readonly id: string;
  readonly projectId: string;
  readonly repo: string;
  readonly worktree: string;
  readonly baseCommit: string;
  readonly baseBranch: string | null;
}

interface Snapshot {
  readonly session: TrackedSession;
  readonly tree: string;
  /** The commit the worktree sits on. A merge can move it without changing any file. */
  readonly head: string;
  readonly files: ReadonlySet<string>;
  commit?: string;
}

const NONE: OverlapState = { overlaps: [], baseConflicts: [] };

/**
 * Warns when sessions in one repository step on each other.
 *
 * Two layers. The moment a session's diff is refreshed, its changed files are
 * compared with every other open session's: no git work, so this is instant,
 * and it says "also changed by". Then, debounced, each overlapping pair is
 * merged in memory with `git merge-tree` (as landing does), and so is each
 * session with its base branch if that moved. That tells a real conflict from
 * two edits to one file that merge cleanly. Worktrees, branches and the user's
 * checkout are never touched: snapshots are commit objects with no ref.
 */
export class OverlapTracker {
  readonly #snapshots = new Map<string, Snapshot>();
  /**
   * Merge results by pair of sessions, with the snapshots they were computed
   * for. A pair isn't merged again until one side changes, and the last result
   * keeps showing while a newer one is worked out.
   */
  readonly #merges = new Map<string, { readonly commits: string; readonly conflicts: string[] }>();
  readonly #baseConflicts = new Map<string, string[]>();
  readonly #timers = new Map<string, NodeJS.Timeout>();
  readonly #running = new Map<string, Promise<void>>();
  readonly #again = new Set<string>();

  constructor(
    private readonly options: {
      /** Called with the sessions whose overlap state may have changed. */
      readonly onChange: (sessionIds: string[]) => void;
      readonly debounceMs?: number;
    },
  ) {}

  /** Records a session's current snapshot and changed files, then schedules a check of its repository. */
  update(session: TrackedSession, snapshot: { readonly tree: string; readonly head: string }, files: ReadonlyArray<string>): void {
    const before = this.#snapshots.get(session.id);
    if (before && before.tree === snapshot.tree && before.head === snapshot.head) return;
    this.#snapshots.set(session.id, { session, tree: snapshot.tree, head: snapshot.head, files: new Set(files) });
    this.options.onChange(this.#projectSessions(session.projectId));
    this.schedule(session.projectId);
  }

  /** Forgets a session that landed or was discarded. */
  remove(sessionId: string): void {
    const snapshot = this.#snapshots.get(sessionId);
    if (!snapshot) return;
    this.#snapshots.delete(sessionId);
    this.#baseConflicts.delete(sessionId);
    for (const key of this.#merges.keys()) if (key.split(":").includes(sessionId)) this.#merges.delete(key);
    this.options.onChange(this.#projectSessions(snapshot.session.projectId));
  }

  /** Checks a repository again soon, such as after its base branch moved. */
  schedule(projectId: string): void {
    clearTimeout(this.#timers.get(projectId));
    this.#timers.set(
      projectId,
      setTimeout(() => {
        this.#timers.delete(projectId);
        void this.check(projectId);
      }, this.options.debounceMs ?? 1_000),
    );
  }

  /** Runs the merge checks for a repository now. One check per repository runs at a time. */
  async check(projectId: string): Promise<void> {
    const running = this.#running.get(projectId);
    if (running) {
      this.#again.add(projectId);
      return running;
    }
    const run = this.#check(projectId).finally(() => {
      this.#running.delete(projectId);
      if (this.#again.delete(projectId)) void this.check(projectId);
    });
    this.#running.set(projectId, run);
    return run;
  }

  /** The current state for one session. */
  state(sessionId: string): OverlapState {
    const mine = this.#snapshots.get(sessionId);
    if (!mine || mine.files.size === 0) return NONE;
    const overlaps: Overlap[] = [];
    for (const other of this.#snapshots.values()) {
      if (other.session.id === sessionId || other.session.projectId !== mine.session.projectId) continue;
      const files = [...mine.files].filter((file) => other.files.has(file)).sort();
      if (files.length === 0) continue;
      const merged = this.#merges.get(pairKey(sessionId, other.session.id));
      overlaps.push({ sessionId: other.session.id, files, conflicts: merged ? merged.conflicts : null });
    }
    return { overlaps, baseConflicts: this.#baseConflicts.get(sessionId) ?? [] };
  }

  async #check(projectId: string): Promise<void> {
    const snapshots = [...this.#snapshots.values()].filter((s) => s.session.projectId === projectId && s.files.size > 0);
    const before = new Map(snapshots.map((s) => [s.session.id, JSON.stringify(this.state(s.session.id))]));

    for (const snapshot of snapshots) {
      try {
        snapshot.commit ??= await snapshotCommit(snapshot.session.worktree, snapshot.tree, snapshot.head);
      } catch {
        // The worktree is gone or mid-change; the next refresh tries again.
      }
    }
    const ready = snapshots.filter((s): s is Snapshot & { commit: string } => s.commit !== undefined);

    // Each pair that touched the same files, merged as if both landed.
    for (let i = 0; i < ready.length; i++) {
      for (let j = i + 1; j < ready.length; j++) {
        const a = ready[i]!;
        const b = ready[j]!;
        const key = pairKey(a.session.id, b.session.id);
        if (![...a.files].some((file) => b.files.has(file))) {
          this.#merges.delete(key);
          continue;
        }
        const commits = pairKey(a.commit, b.commit);
        if (this.#merges.get(key)?.commits === commits) continue;
        try {
          this.#merges.set(key, { commits, conflicts: await mergeConflicts(a.session.repo, a.commit, b.commit) });
        } catch {
          // Leave the last result in place.
        }
      }
    }

    // Each session against its base branch, if that has moved on.
    for (const snapshot of ready) {
      const { baseBranch, baseCommit, repo, id } = snapshot.session;
      const tip = baseBranch ? await branchTip(repo, baseBranch) : undefined;
      if (!tip || tip === baseCommit) {
        this.#baseConflicts.delete(id);
        continue;
      }
      try {
        this.#baseConflicts.set(id, await mergeConflicts(repo, snapshot.commit, tip));
      } catch {
        this.#baseConflicts.delete(id);
      }
    }

    const changed = snapshots.filter((s) => before.get(s.session.id) !== JSON.stringify(this.state(s.session.id))).map((s) => s.session.id);
    if (changed.length > 0) this.options.onChange(changed);
  }

  #projectSessions(projectId: string): string[] {
    return [...this.#snapshots.values()].filter((s) => s.session.projectId === projectId).map((s) => s.session.id);
  }
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}
