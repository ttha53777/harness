import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useMemo, useState } from "react";

import { select, setTheme, togglePanel, useStore } from "../lib/store.ts";
import { openRepository } from "./actions.ts";
import { cx, Kbd, StatusDot } from "./ui.tsx";

interface Command {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
  readonly group: "Sessions" | "Actions";
  readonly status?: Parameters<typeof StatusDot>[0]["status"];
  readonly run: () => void;
}

/** ⌘K: every session and action, by name. */
export function CommandBar({ onAgents }: { readonly onAgents: () => void }) {
  const open = useStore((s) => s.commandBarOpen);
  const sessions = useStore((s) => s.sessions);
  const projects = useStore((s) => s.projects);
  const agents = useStore((s) => s.agents);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const close = () => {
    useStore.setState({ commandBarOpen: false });
    setQuery("");
    setIndex(0);
  };

  const commands = useMemo<Command[]>(() => {
    const projectName = (id: string) => projects.find((project) => project.id === id)?.name ?? "";
    const agentName = (id: string) => agents.find((agent) => agent.id === id)?.label ?? id;
    return [
      { id: "new", label: "New session", hint: "⌘N", group: "Actions", run: () => select({ kind: "new" }) },
      ...projects.map((project) => ({
        id: `new:${project.id}`,
        label: `New session in ${project.name}`,
        group: "Actions" as const,
        run: () => select({ kind: "new", projectId: project.id }),
      })),
      ...projects.map((project) => ({
        id: `instructions:${project.id}`,
        label: `Agent instructions in ${project.name}`,
        group: "Actions" as const,
        run: () => useStore.setState({ instructionsFor: project.id }),
      })),
      { id: "open", label: "Open a repository", hint: "⌘O", group: "Actions", run: () => void openRepository() },
      { id: "panel", label: "Toggle the changes panel", hint: "⌘\\", group: "Actions", run: () => togglePanel() },
      { id: "agents", label: "Agents and sign-in", group: "Actions", run: onAgents },
      { id: "light", label: "Theme: light", group: "Actions", run: () => setTheme("light") },
      { id: "dark", label: "Theme: dark", group: "Actions", run: () => setTheme("dark") },
      { id: "system", label: "Theme: match system", group: "Actions", run: () => setTheme("system") },
      ...Object.values(sessions)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((session) => ({
          id: session.id,
          label: session.title,
          hint: `${agentName(session.provider)} · ${projectName(session.projectId)}`,
          group: "Sessions" as const,
          status: session.status,
          run: () => select({ kind: "session", id: session.id }),
        })),
    ];
  }, [sessions, projects, agents, onAgents]);

  const matches = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return commands.filter((command) => words.every((word) => `${command.label} ${command.hint ?? ""}`.toLowerCase().includes(word))).slice(0, 40);
  }, [commands, query]);

  const run = (command: Command | undefined) => {
    if (!command) return;
    close();
    command.run();
  };

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => (next ? useStore.setState({ commandBarOpen: true }) : close())}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-black/20" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="rise fixed left-1/2 top-[16%] z-50 w-[580px] max-w-[calc(100vw-48px)] -translate-x-1/2 overflow-hidden rounded-pop border border-line bg-raised shadow-pop outline-none"
        >
          <DialogPrimitive.Title className="sr-only">Command bar</DialogPrimitive.Title>
          <input
            autoFocus
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setIndex(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") setIndex((i) => Math.min(matches.length - 1, i + 1));
              else if (event.key === "ArrowUp") setIndex((i) => Math.max(0, i - 1));
              else if (event.key === "Enter") run(matches[index]);
              else return;
              event.preventDefault();
            }}
            placeholder="Go to a session or run a command"
            className="selectable h-12 w-full border-b border-line bg-transparent px-4 text-[14px] outline-none placeholder:text-ink3"
          />
          <div className="max-h-[360px] overflow-y-auto p-1.5">
            {matches.map((command, i) => (
              <button
                key={command.id}
                onMouseMove={() => setIndex(i)}
                onClick={() => run(command)}
                className={cx("flex h-8 w-full items-center gap-2.5 rounded-ctl px-2.5 text-left text-[13px]", i === index && "bg-sel")}
              >
                {command.status ? <StatusDot status={command.status} /> : <span className="size-2" />}
                <span className="min-w-0 flex-1 truncate">{command.label}</span>
                {command.hint && <Kbd>{command.hint}</Kbd>}
              </button>
            ))}
            {matches.length === 0 && <p className="px-3 py-3 text-[13px] text-ink3">Nothing matches.</p>}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
