import type { ProjectView, SessionView } from "@harness/daemon";
import { ChevronRight, FolderPlus, Monitor, Moon, MoreHorizontal, Plus, SquarePen, Sun } from "lucide-react";
import { memo, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { daemon } from "../lib/daemon.ts";
import { agentReady, attempt, projectSessions, select, setTheme, toast, useStore, type Theme } from "../lib/store.ts";
import { openRepository } from "./actions.ts";
import { ConflictMark } from "./Overlaps.tsx";
import { ago, cx, DiffCount, duration, IconButton, Kbd, Menu, MENU_ITEM, POPOVER, StatusDot, useNow } from "./ui.tsx";

export function Sidebar({ onAgents }: { readonly onAgents: () => void }) {
  const projects = useStore((s) => s.projects);
  const agents = useStore((s) => s.agents);

  return (
    <aside className="flex h-full w-[260px] shrink-0 flex-col border-r border-line bg-side">
      <div className="drag flex h-[52px] shrink-0 items-center justify-end gap-0.5 px-2.5">
        <IconButton label="Open a repository (⌘O)" className="no-drag" onClick={() => void openRepository()}>
          <FolderPlus size={16} strokeWidth={1.75} />
        </IconButton>
        <IconButton label="New session (⌘N)" className="no-drag" onClick={() => select({ kind: "new" })}>
          <SquarePen size={16} strokeWidth={1.75} />
        </IconButton>
      </div>

      <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" aria-label="Sessions">
        {projects.map((project) => (
          <ProjectGroup key={project.id} project={project} />
        ))}
        {projects.length === 0 && <p className="px-2 py-1 text-[12px] text-ink3">No repositories yet.</p>}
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

function ProjectGroup({ project }: { readonly project: ProjectView }) {
  const sessions = useStore(useShallow((s) => projectSessions(s.sessions, project.id)));
  const [showLanded, setShowLanded] = useState(false);
  const open = sessions.filter((session) => session.status !== "landed");
  const landed = sessions.filter((session) => session.status === "landed");

  return (
    <section className="mt-3 first:mt-1">
      <div className="group flex h-7 items-center gap-1 px-2">
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink3" title={project.path}>
          {project.name}
        </span>
        <Menu.Root>
          <Menu.Trigger
            aria-label={`${project.name} options`}
            className="flex size-5 items-center justify-center rounded text-ink3 opacity-0 outline-none hover:bg-hover hover:text-ink group-hover:opacity-100 data-[state=open]:opacity-100"
          >
            <MoreHorizontal size={14} />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content align="start" sideOffset={4} className={POPOVER}>
              <Menu.Item className={MENU_ITEM} onSelect={() => select({ kind: "new", projectId: project.id })}>
                New session
              </Menu.Item>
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
        <button
          aria-label={`New session in ${project.name}`}
          onClick={() => select({ kind: "new", projectId: project.id })}
          className="flex size-5 items-center justify-center rounded text-ink3 opacity-0 hover:bg-hover hover:text-ink group-hover:opacity-100"
        >
          <Plus size={14} />
        </button>
      </div>
      {open.map((session) => (
        <SessionRow key={session.id} session={session} />
      ))}
      {open.length === 0 && landed.length === 0 && (
        <button
          onClick={() => select({ kind: "new", projectId: project.id })}
          className="flex h-[30px] w-full items-center rounded-ctl px-2 text-left text-[12.5px] text-ink3 hover:bg-hover hover:text-ink2"
        >
          Start a session
        </button>
      )}
      {landed.length > 0 && (
        <>
          <button
            onClick={() => setShowLanded(!showLanded)}
            className="flex h-6 w-full items-center gap-1 rounded-ctl px-2 text-[12px] text-ink3 hover:text-ink2"
          >
            <ChevronRight size={12} className={cx("transition-transform", showLanded && "rotate-90")} />
            {landed.length} done
          </button>
          {showLanded && landed.map((session) => <SessionRow key={session.id} session={session} />)}
        </>
      )}
    </section>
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
        "flex h-[30px] w-full items-center gap-2.5 rounded-ctl px-2 text-left transition-colors duration-[120ms]",
        selected ? "bg-sel text-ink" : "text-ink2 hover:bg-hover hover:text-ink",
      )}
    >
      <StatusDot status={session.status} />
      <span className={cx("min-w-0 flex-1 truncate text-[13px]", session.status === "landed" && "text-ink3")}>{session.title}</span>
      <ConflictMark session={session} />
      <span className="shrink-0 text-[11.5px] text-ink3 tabular">
        {session.status === "working" && session.turnStartedAt ? (
          duration(now - session.turnStartedAt)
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
