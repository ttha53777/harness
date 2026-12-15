import type { SessionView } from "@harness/daemon";
import { Check, CornerDownRight, Paperclip, X } from "lucide-react";
import { useMemo } from "react";

import { useStore } from "../lib/store.ts";
import { cx, DiffCount, Hint, Menu, POPOVER, StatusDot } from "./ui.tsx";

/** At most this many sessions go along with one prompt. */
export const MAX_ATTACHED = 5;

/**
 * Picks other sessions whose task, last summary and changes the agent reads
 * with the prompt. Sessions in the same repository come first.
 */
export function AttachMenu({
  projectId,
  exclude,
  selected,
  onToggle,
}: {
  readonly projectId: string | undefined;
  readonly exclude?: string;
  readonly selected: ReadonlyArray<string>;
  readonly onToggle: (sessionId: string) => void;
}) {
  const sessions = useStore((s) => s.sessions);
  const projects = useStore((s) => s.projects);
  const candidates = useMemo(() => {
    const all = Object.values(sessions).filter((session) => session.id !== exclude && session.outcome !== "discarded");
    const rank = (session: SessionView) => (session.projectId === projectId ? 0 : 1) + (session.outcome ? 2 : 0);
    return all.sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt).slice(0, 12);
  }, [sessions, projectId, exclude]);
  const full = selected.length >= MAX_ATTACHED;

  return (
    <Menu.Root>
      <Hint label="Attach another session's work">
        <Menu.Trigger
          aria-label="Attach another session's work"
          disabled={candidates.length === 0}
          className="inline-flex size-6 items-center justify-center rounded-ctl text-ink3 outline-none transition-colors hover:bg-hover hover:text-ink data-[state=open]:bg-hover disabled:opacity-40"
        >
          <Paperclip size={14} strokeWidth={1.75} />
        </Menu.Trigger>
      </Hint>
      <Menu.Portal>
        <Menu.Content align="start" side="top" sideOffset={6} className={cx(POPOVER, "w-[360px]")}>
          <p className="px-2 pb-1 pt-1.5 text-[12px] leading-[1.45] text-ink3">
            The agent reads each one's task, its last message and its changes.
          </p>
          {candidates.map((session) => {
            const on = selected.includes(session.id);
            const elsewhere = session.projectId !== projectId ? projects.find((project) => project.id === session.projectId)?.name : undefined;
            return (
              <Menu.Item
                key={session.id}
                disabled={!on && full}
                onSelect={(event) => {
                  event.preventDefault();
                  onToggle(session.id);
                }}
                className={cx(POPOVER_ROW)}
              >
                <span className="flex w-4 shrink-0 justify-center pt-[3px]">{on && <Check size={13} />}</span>
                <StatusDot status={session.status} className="mt-[6px]" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{session.title}</span>
                  {elsewhere && <span className="truncate text-[12px] text-ink3">{elsewhere}</span>}
                </span>
                {session.diff && session.diff.files > 0 && !session.outcome && (
                  <DiffCount added={session.diff.added} removed={session.diff.removed} className="mt-[2px] shrink-0" />
                )}
              </Menu.Item>
            );
          })}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

const POPOVER_ROW =
  "flex cursor-default items-start gap-2 rounded-[6px] px-2 py-1.5 text-[13px] text-ink outline-none data-[highlighted]:bg-hover data-[disabled]:opacity-45";

/** The sessions attached to a prompt, each removable. */
export function AttachedChips({ ids, onRemove }: { readonly ids: ReadonlyArray<string>; readonly onRemove: (sessionId: string) => void }) {
  const sessions = useStore((s) => s.sessions);
  if (ids.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
      {ids.map((id) => (
        <span
          key={id}
          className="inline-flex h-6 max-w-[260px] items-center gap-1.5 rounded-ctl border border-line bg-sunk pl-1.5 pr-0.5 text-[12px] text-ink2"
          title="The agent reads this session's task, last message and changes"
        >
          <CornerDownRight size={12} strokeWidth={2} className="shrink-0 text-ink3" />
          <span className="min-w-0 truncate">{sessions[id]?.title ?? "A session"}</span>
          <button
            aria-label={`Detach ${sessions[id]?.title ?? "session"}`}
            onClick={() => onRemove(id)}
            className="flex size-5 shrink-0 items-center justify-center rounded text-ink3 hover:bg-hover hover:text-ink"
          >
            <X size={12} />
          </button>
        </span>
      ))}
    </div>
  );
}

export function toggled(list: ReadonlyArray<string>, id: string): string[] {
  return list.includes(id) ? list.filter((entry) => entry !== id) : [...list, id].slice(0, MAX_ATTACHED);
}
