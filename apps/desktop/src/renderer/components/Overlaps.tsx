import type { SessionView } from "@harness/daemon";
import { GitMerge } from "lucide-react";

import { select, useStore } from "../lib/store.ts";
import { sendMessage } from "./actions.ts";
import { Button, Hint } from "./ui.tsx";

/** Whether landing this session would run into another one or its base branch. */
export function hasConflict(session: SessionView): boolean {
  return session.baseConflicts.length > 0 || session.overlaps.some((overlap) => (overlap.conflicts?.length ?? 0) > 0);
}

/** Files this session shares with others, and with whom, for marking the file list. */
export function sharedFiles(session: SessionView): Map<string, { readonly conflict: boolean; readonly with: string[] }> {
  const sessions = useStore.getState().sessions;
  const files = new Map<string, { conflict: boolean; with: string[] }>();
  for (const overlap of session.overlaps) {
    const title = sessions[overlap.sessionId]?.title ?? "another session";
    for (const file of overlap.files) {
      const entry = files.get(file) ?? { conflict: false, with: [] };
      entry.with.push(title);
      if (overlap.conflicts?.includes(file)) entry.conflict = true;
      files.set(file, entry);
    }
  }
  for (const file of session.baseConflicts) {
    const entry = files.get(file) ?? { conflict: false, with: [] };
    entry.conflict = true;
    entry.with.push(session.baseBranch ?? "the base branch");
    files.set(file, entry);
  }
  return files;
}

const list = (files: ReadonlyArray<string>) => {
  const names = files.map((file) => file.split("/").at(-1));
  return names.length <= 3 ? names.join(", ") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
};

/** A quiet mark in the sidebar for a session that would conflict. */
export function ConflictMark({ session }: { readonly session: SessionView }) {
  const sessions = useStore((s) => s.sessions);
  if (session.outcome || !hasConflict(session)) return null;
  const others = session.overlaps.filter((o) => (o.conflicts?.length ?? 0) > 0).map((o) => `“${sessions[o.sessionId]?.title ?? "another session"}”`);
  const label =
    session.baseConflicts.length > 0
      ? `Conflicts with ${session.baseBranch ?? "its base branch"}`
      : `Conflicts with ${others.join(" and ")}`;
  return (
    <Hint label={label}>
      <span className="flex shrink-0 text-ink2" aria-label={label}>
        <GitMerge size={13} strokeWidth={2} />
      </span>
    </Hint>
  );
}

/** What the changes panel says about other sessions and the base branch. */
export function OverlapNotice({ session }: { readonly session: SessionView }) {
  const sessions = useStore((s) => s.sessions);
  if (session.outcome) return null;
  const base = session.baseBranch ?? "the base branch";
  const conflicting = session.overlaps.filter((o) => (o.conflicts?.length ?? 0) > 0);
  const clean = session.overlaps.filter((o) => o.conflicts?.length === 0 || o.conflicts === null);
  if (session.baseConflicts.length === 0 && session.overlaps.length === 0) return null;
  const busy = session.status === "working" || session.status === "needs-you";

  const other = (sessionId: string) => (
    <button className="font-medium text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink" onClick={() => select({ kind: "session", id: sessionId })}>
      {sessions[sessionId]?.title ?? "another session"}
    </button>
  );

  return (
    <div className="flex flex-col gap-2 border-b border-line px-3 py-2.5 text-[12.5px] leading-[1.5]">
      {session.baseConflicts.length > 0 && (
        <div className="flex items-start gap-2">
          <GitMerge size={14} className="mt-[2px] shrink-0 text-ink" />
          <div className="min-w-0 flex-1">
            <p>
              <span className="font-medium">{base}</span> has moved on and now conflicts with this session in {list(session.baseConflicts)}. Landing will
              fail until the agent brings in {base}.
            </p>
            <Button
              size="sm"
              className="mt-1.5"
              disabled={busy}
              onClick={() =>
                void sendMessage(
                  session.id,
                  `${base} has moved on since you started, and it now conflicts with your changes in: ${session.baseConflicts.join(", ")}.\n\n` +
                    `Commit your work on this branch, then merge ${base} into it (git merge ${base}) and resolve the conflicts so both sets of ` +
                    `changes work together. Run the tests if the project has them. Don't push or switch branches.`,
                )
              }
            >
              Ask the agent to bring in {base}
            </Button>
          </div>
        </div>
      )}
      {conflicting.map((overlap) => (
        <div key={overlap.sessionId} className="flex items-start gap-2">
          <GitMerge size={14} className="mt-[2px] shrink-0 text-ink" />
          <p className="min-w-0">
            Conflicts with {other(overlap.sessionId)} in {list(overlap.conflicts ?? [])}. Whichever lands second will need its agent to resolve them.
          </p>
        </div>
      ))}
      {clean.map((overlap) => (
        <p key={overlap.sessionId} className="pl-[22px] text-ink3">
          Also changed by {other(overlap.sessionId)}: {list(overlap.files)}.{" "}
          {overlap.conflicts === null ? <span className="shimmer">Checking</span> : "Merges cleanly."}
        </p>
      ))}
    </div>
  );
}
