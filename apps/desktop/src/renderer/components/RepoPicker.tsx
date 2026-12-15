import type { ProjectView } from "@harness/daemon";
import { Check, ChevronDown, Folder } from "lucide-react";
import { useMemo, useState } from "react";

import { useStore } from "../lib/store.ts";
import { openRepository } from "./actions.ts";
import { cx, Kbd, Menu, MENU_ITEM, POPOVER } from "./ui.tsx";

/** "~/code/api" instead of "/Users/someone/code/api". */
export function shortPath(path: string): string {
  return path.replace(/^\/Users\/[^/]+/, "~");
}

function useOpenCounts(): Record<string, number> {
  const sessions = useStore((s) => s.sessions);
  return useMemo(() => {
    const counts: Record<string, number> = {};
    for (const session of Object.values(sessions)) if (!session.outcome) counts[session.projectId] = (counts[session.projectId] ?? 0) + 1;
    return counts;
  }, [sessions]);
}

/** The repository a new session starts in, as a chip that switches it. */
export function RepoChip({ projectId, onChange }: { readonly projectId: string; readonly onChange: (projectId: string) => void }) {
  const projects = useStore((s) => s.projects);
  const counts = useOpenCounts();
  const current = projects.find((project) => project.id === projectId);
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label="Repository"
        className="inline-flex h-[26px] max-w-[260px] items-center gap-1.5 rounded-ctl border border-line bg-sunk pl-2 pr-1.5 text-[12.5px] font-medium text-ink outline-none transition-colors hover:border-line-strong data-[state=open]:border-line-strong"
      >
        <Folder size={13} strokeWidth={2} className="shrink-0 text-ink3" />
        <span className="truncate">{current?.name ?? "Pick a repository"}</span>
        <ChevronDown size={12} strokeWidth={2} className="shrink-0 text-ink3" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="start" sideOffset={6} className={cx(POPOVER, "w-[320px]")}>
          {projects.map((project) => (
            <Menu.Item key={project.id} onSelect={() => onChange(project.id)} className={MENU_ITEM}>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-medium">{project.name}</span>
                <span className="truncate font-mono text-[11px] text-ink3">{shortPath(project.path)}</span>
              </span>
              {counts[project.id] ? <span className="shrink-0 text-[11.5px] text-ink3">{counts[project.id]} open</span> : null}
              <span className="flex w-4 shrink-0 justify-center">{project.id === projectId && <Check size={13} />}</span>
            </Menu.Item>
          ))}
          {projects.length > 0 && <Menu.Separator className="my-1 h-px bg-line" />}
          <Menu.Item onSelect={() => void openRepository()} className={MENU_ITEM}>
            <span className="flex-1 text-ink2">Open another folder…</span>
            <Kbd>⌘O</Kbd>
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

interface Mention {
  /** Where the "@" is. */
  readonly start: number;
  readonly query: string;
}

/**
 * Typing "@" at the start of a word suggests repositories; picking one makes
 * it the session's repository and takes the "@word" back out of the prompt.
 */
export function useRepoMention({
  text,
  caret,
  projects,
}: {
  readonly text: string;
  readonly caret: number;
  readonly projects: ReadonlyArray<ProjectView>;
}) {
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [index, setIndex] = useState(0);
  const mention = useMemo<Mention | null>(() => {
    const match = /(?:^|\s)@([\w.-]*)$/.exec(text.slice(0, caret));
    return match ? { start: caret - match[1]!.length - 1, query: match[1]! } : null;
  }, [text, caret]);
  const matches = useMemo(() => {
    if (!mention || mention.start === dismissed) return [];
    const query = mention.query.toLowerCase();
    return projects
      .filter((project) => project.name.toLowerCase().includes(query))
      .sort((a, b) => Number(!a.name.toLowerCase().startsWith(query)) - Number(!b.name.toLowerCase().startsWith(query)))
      .slice(0, 6);
  }, [mention, dismissed, projects]);
  const active = Math.min(index, Math.max(0, matches.length - 1));

  return {
    matches,
    active,
    /** The prompt without the "@word", and where the caret goes. */
    remove(): { text: string; caret: number } {
      if (!mention) return { text, caret };
      const before = text.slice(0, mention.start);
      const after = text.slice(caret).replace(/^ /, before.endsWith(" ") || before === "" ? "" : " ");
      return { text: before + after, caret: mention.start };
    },
    /** Handles the keys the suggestions use; returns the project picked, if any. */
    onKeyDown(event: React.KeyboardEvent): ProjectView | "handled" | undefined {
      if (matches.length === 0 || event.nativeEvent.isComposing) return undefined;
      if (event.key === "ArrowDown") setIndex((active + 1) % matches.length);
      else if (event.key === "ArrowUp") setIndex((active - 1 + matches.length) % matches.length);
      else if (event.key === "Escape") setDismissed(mention?.start ?? null);
      else if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        setIndex(0);
        return matches[active];
      } else return undefined;
      event.preventDefault();
      event.stopPropagation();
      return "handled";
    },
    setIndex,
  };
}

/** The suggestions under the composer while typing "@". */
export function MentionMenu({
  matches,
  active,
  onPick,
  onHover,
}: {
  readonly matches: ReadonlyArray<ProjectView>;
  readonly active: number;
  readonly onPick: (project: ProjectView) => void;
  readonly onHover: (index: number) => void;
}) {
  if (matches.length === 0) return null;
  return (
    <div role="listbox" aria-label="Repositories" className={cx(POPOVER, "absolute left-3 top-[calc(100%+6px)] z-30 w-[320px]")}>
      <p className="px-2 pb-1 pt-0.5 text-[11.5px] text-ink3">Start this session in</p>
      {matches.map((project, i) => (
        <button
          key={project.id}
          role="option"
          aria-selected={i === active}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onPick(project)}
          onMouseMove={() => onHover(i)}
          className={cx(MENU_ITEM, "w-full text-left", i === active && "bg-sel")}
        >
          <Folder size={13} strokeWidth={2} className="shrink-0 text-ink3" />
          <span className="max-w-[60%] shrink-0 truncate font-medium">{project.name}</span>
          <span className="min-w-0 flex-1 truncate text-right font-mono text-[11px] text-ink3" title={project.path}>
            {shortPath(project.path)}
          </span>
        </button>
      ))}
    </div>
  );
}
