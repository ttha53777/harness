import type { ProjectView, SessionView } from "@harness/daemon";
import { ChevronRight, Columns2, Folder, GitPullRequest, Monitor, Moon, MoreHorizontal, Plus, Search, SquarePen, Sun } from "lucide-react";
import { memo, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { daemon } from "../lib/daemon.ts";
import { agentReady, attempt, projectSessions, select, setCollapsed, setTheme, toast, useStore, visibleAgents, type Theme } from "../lib/store.ts";
import { openRepository } from "./actions.ts";
import { ConflictMark } from "./Overlaps.tsx";
import { ago, cx, DiffCount, duration, Hint, IconButton, Kbd, Menu, MENU_ITEM, POPOVER, STATUS_LABEL, StatusDot, useNow } from "./ui.tsx";

export function Sidebar({ onAgents }: { readonly onAgents: () => void }) {
  const projects = useStore((s) => s.projects);
  const agents = visibleAgents(useStore((s) => s.agents));
  const newActive = useStore((s) => s.selection?.kind === "new");

  return (
    <aside className="flex h-full w-[260px] shrink-0 flex-col border-r border-line bg-side">
      <div className="drag h-[52px] shrink-0" />

      <div className="flex flex-col gap-px px-2">
        <TopRow icon={SquarePen} label="New session" keys="⌘N" active={newActive} onClick={() => select({ kind: "new" })} />
        <TopRow icon={Search} label="Search" keys="⌘K" onClick={() => useStore.setState({ commandBarOpen: true })} />
      </div>

      <div className="mt-4 flex h-7 shrink-0 items-center pl-4 pr-2.5">
        <span className="flex-1 text-[11.5px] font-medium text-ink3">Repositories</span>
        <IconButton label="Open a repository (⌘O)" className="size-6" onClick={() => void openRepository()}>
          <Plus size={14} strokeWidth={2} />
        </IconButton>
      </div>

      <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" aria-label="Repositories">
        {projects.map((project) => (
          <ProjectGroup key={project.id} project={project} />
        ))}
        {projects.length === 0 && (
          <button
            onClick={() => void openRepository()}
            className="flex h-[30px] w-full items-center gap-2 rounded-ctl px-2 text-left text-[12.5px] text-ink3 hover:bg-hover hover:text-ink2"
          >
            <Folder size={14} /> Open a repository
          </button>
        )}
      </nav>

      <div className="flex shrink-0 items-center gap-1 border-t border-line px-2.5 py-2">
        <button
          onClick={onAgents}
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-ctl px-1.5 py-1 text-left text-[12px] text-ink2 hover:bg-hover hover:text-ink"
        >
          {agents.map((agent) => (
            <span key={agent.id} className="flex items-center gap-1.5 truncate">
              <span className={cx("size-1.5 rounded-full", agentReady(agent) ? "bg-ink2" : "border border-ink3")} />
              {agent.label}
            </span>
          ))}
          {agents.length === 0 && <span className="shimmer">Finding agents</span>}
        </button>
        <ThemeMenu />
      </div>
    </aside>
  );
}

function TopRow({
  icon: Icon,
  label,
  keys,
  active,
  onClick,
}: {
  readonly icon: typeof Search;
  readonly label: string;
  readonly keys: string;
  readonly active?: boolean;
  readonly onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={cx(
        "group flex h-[30px] items-center gap-2.5 rounded-ctl px-2 text-left text-[13px] transition-colors duration-[120ms]",
        active ? "bg-sel text-ink" : "text-ink2 hover:bg-hover hover:text-ink",
      )}
    >
      <Icon size={15} strokeWidth={1.75} />
      <span className="flex-1">{label}</span>
      <span className="text-[11.5px] text-ink3 opacity-0 transition-opacity group-hover:opacity-100">{keys}</span>
    </button>
  );
}

/** The status a folded repository shows: the one that most needs attention, and how many have it. */
function foldedStatus(sessions: ReadonlyArray<SessionView>): { status: SessionView["status"]; count: number } | null {
  for (const status of ["needs-you", "working", "failed", "ready"] as const) {
    const count = sessions.filter((session) => session.status === status).length;
    if (count > 0) return { status, count };
  }
  return null;
}

function ProjectGroup({ project }: { readonly project: ProjectView }) {
  const sessions = useStore(useShallow((s) => projectSessions(s.sessions, project.id)));
  const collapsed = useStore((s) => s.collapsed.includes(project.id));
  const [showLanded, setShowLanded] = useState(false);
  const open = sessions.filter((session) => !session.outcome);
  const all = entries(sessions);
  const openEntries = all.filter((entry) => entry.sessions.some((session) => !session.outcome));
  const doneEntries = all.filter((entry) => entry.sessions.every((session) => session.outcome));
  const folded = collapsed ? foldedStatus(open) : null;

  return (
    <section className="mb-0.5">
      <div className="group flex h-[30px] items-center rounded-ctl hover:bg-hover">
        <button
          onClick={() => setCollapsed(project.id, !collapsed)}
          aria-expanded={!collapsed}
          title={project.path}
          className="flex h-full min-w-0 flex-1 items-center gap-1.5 pl-1.5 pr-1 text-left"
        >
          <ChevronRight size={12} strokeWidth={2.25} className={cx("shrink-0 text-ink3 transition-transform duration-[120ms]", !collapsed && "rotate-90")} />
          <Folder size={15} strokeWidth={1.75} className="shrink-0 text-ink2" />
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{project.name}</span>
          {folded && (
            <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-ink2 tabular" aria-label={`${folded.count} ${STATUS_LABEL[folded.status].toLowerCase()}`}>
              <StatusDot status={folded.status} />
              {folded.count}
            </span>
          )}
        </button>
        <Menu.Root>
          <Menu.Trigger
            aria-label={`${project.name} options`}
            className="flex size-6 shrink-0 items-center justify-center rounded text-ink3 opacity-0 outline-none hover:bg-sel hover:text-ink group-hover:opacity-100 data-[state=open]:opacity-100"
          >
            <MoreHorizontal size={14} />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content align="start" sideOffset={4} className={POPOVER}>
              <Menu.Item className={MENU_ITEM} onSelect={() => select({ kind: "new", projectId: project.id })}>
                New session
              </Menu.Item>
              <Menu.Item className={MENU_ITEM} onSelect={() => useStore.setState({ instructionsFor: project.id })}>
                Agent instructions…
              </Menu.Item>
              <Menu.Separator className="my-1 h-px bg-line" />
              <Menu.Item
                className={MENU_ITEM}
                onSelect={() =>
                  void attempt(daemon.request("projects.remove", { projectId: project.id })).then((done) => {
                    if (done !== undefined) toast(`Removed ${project.name}. Its files are untouched.`);
                  })
                }
              >
                Remove from Harness
              </Menu.Item>
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
        <Hint label={`New session in ${project.name}`}>
          <button
            aria-label={`New session in ${project.name}`}
            onClick={() => {
              setCollapsed(project.id, false);
              select({ kind: "new", projectId: project.id });
            }}
            className="mr-0.5 flex size-6 shrink-0 items-center justify-center rounded text-ink3 hover:bg-sel hover:text-ink"
          >
            <SquarePen size={14} strokeWidth={1.75} />
          </button>
        </Hint>
      </div>
      {!collapsed && (
        <div className="mb-1.5 flex flex-col">
          {openEntries.map((entry) => <EntryRow key={entry.id} entry={entry} />)}
          {openEntries.length === 0 && doneEntries.length === 0 && (
            <button
              onClick={() => select({ kind: "new", projectId: project.id })}
              className="flex h-[28px] w-full items-center rounded-ctl pl-[30px] pr-2 text-left text-[12.5px] text-ink3 hover:bg-hover hover:text-ink2"
            >
              Start a session
            </button>
          )}
          {doneEntries.length > 0 && (
            <>
              <button
                onClick={() => setShowLanded(!showLanded)}
                className="flex h-[26px] w-full items-center gap-1 rounded-ctl pl-[30px] pr-2 text-[12px] text-ink3 hover:text-ink2"
              >
                {doneEntries.length} done
                <ChevronRight size={11} className={cx("transition-transform", showLanded && "rotate-90")} />
              </button>
              {showLanded && doneEntries.map((entry) => <EntryRow key={entry.id} entry={entry} />)}
            </>
          )}
        </div>
      )}
    </section>
  );
}

/** A sidebar row: one session, or the attempts of one compared task. */
interface Entry {
  readonly id: string;
  readonly group: boolean;
  readonly sessions: SessionView[];
}

/** Sessions in sidebar order, with each comparison's attempts folded into one entry where its first one sits. */
function entries(sessions: ReadonlyArray<SessionView>): Entry[] {
  const result: Entry[] = [];
  const groups = new Map<string, Entry>();
  for (const session of sessions) {
    if (!session.groupId) {
      result.push({ id: session.id, group: false, sessions: [session] });
      continue;
    }
    const existing = groups.get(session.groupId);
    if (existing) existing.sessions.push(session);
    else {
      const entry: Entry = { id: session.groupId, group: true, sessions: [session] };
      groups.set(session.groupId, entry);
      result.push(entry);
    }
  }
  return result;
}

function EntryRow({ entry }: { readonly entry: Entry }) {
  return entry.group ? <GroupRow groupId={entry.id} sessions={entry.sessions} /> : <SessionRow session={entry.sessions[0]!} />;
}

const ATTENTION: ReadonlyArray<SessionView["status"]> = ["needs-you", "working", "failed", "ready", "idle", "landed"];

function GroupRow({ groupId, sessions }: { readonly groupId: string; readonly sessions: ReadonlyArray<SessionView> }) {
  const selected = useStore((s) => s.selection?.kind === "group" && s.selection.id === groupId);
  const status = ATTENTION.find((candidate) => sessions.some((session) => session.status === candidate)) ?? "idle";
  const title = sessions[0]?.title ?? "";
  const done = sessions.every((session) => session.outcome);
  return (
    <button
      onClick={() => select({ kind: "group", id: groupId })}
      title={`${title} · ${sessions.length} attempts`}
      aria-current={selected ? "page" : undefined}
      className={cx(
        "flex h-[30px] w-full items-center gap-2.5 rounded-ctl pl-[30px] pr-2 text-left transition-colors duration-[120ms]",
        selected ? "bg-sel text-ink" : "text-ink2 hover:bg-hover hover:text-ink",
      )}
    >
      <StatusDot status={status} />
      <span className={cx("min-w-0 flex-1 truncate text-[13px]", done && "text-ink3")}>{title}</span>
      <span className="flex shrink-0 items-center gap-1 text-[11.5px] text-ink3 tabular" aria-label={`${sessions.length} attempts`}>
        <Columns2 size={12} strokeWidth={1.75} />
        {sessions.length}
      </span>
    </button>
  );
}

const SessionRow = memo(function SessionRow({ session }: { readonly session: SessionView }) {
  const selected = useStore((s) => s.selection?.kind === "session" && s.selection.id === session.id);
  const now = useNow(1000, session.status === "working");
  return (
    <button
      onClick={() => select({ kind: "session", id: session.id })}
      title={session.title}
      aria-current={selected ? "page" : undefined}
      className={cx(
        "flex h-[30px] w-full items-center gap-2.5 rounded-ctl pl-[30px] pr-2 text-left transition-colors duration-[120ms]",
        selected ? "bg-sel text-ink" : "text-ink2 hover:bg-hover hover:text-ink",
      )}
    >
      <StatusDot status={session.status} />
      <span className={cx("min-w-0 flex-1 truncate text-[13px]", session.status === "landed" && "text-ink3")}>{session.title}</span>
      <ConflictMark session={session} />
      <span className="shrink-0 text-[11.5px] text-ink3 tabular">
        {session.status === "working" && session.turnStartedAt ? (
          duration(now - session.turnStartedAt)
        ) : session.pr && session.pr.state !== "closed" && !session.outcome ? (
          <span className="flex items-center gap-1" aria-label={`Pull request ${session.pr.number}`}>
            <GitPullRequest size={12} strokeWidth={1.75} />
            {session.pr.number}
          </span>
        ) : session.status === "ready" && session.diff ? (
          <DiffCount added={session.diff.added} removed={session.diff.removed} />
        ) : (
          ago(session.updatedAt)
        )}
      </span>
    </button>
  );
});

function ThemeMenu() {
  const theme = useStore((s) => s.theme);
  const Icon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  const options: Array<[Theme, string]> = [
    ["system", "Match system"],
    ["light", "Light"],
    ["dark", "Dark"],
  ];
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label="Theme"
        className="flex size-7 items-center justify-center rounded-ctl text-ink3 outline-none hover:bg-hover hover:text-ink"
      >
        <Icon size={15} strokeWidth={1.75} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content side="top" align="end" sideOffset={6} className={POPOVER}>
          {options.map(([value, label]) => (
            <Menu.Item key={value} className={MENU_ITEM} onSelect={() => setTheme(value)}>
              <span className="flex-1">{label}</span>
              {theme === value && <Kbd>✓</Kbd>}
            </Menu.Item>
          ))}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
