import type { ChangesView, SessionView } from "@harness/daemon";
import type { TurnItem } from "@harness/protocol";
import { ArrowUpRight, Columns2, Folder } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { daemon } from "../lib/daemon.ts";
import { groupSessions, select, useStore } from "../lib/store.ts";
import { discardSession } from "./actions.ts";
import { commitMessage, FileDiff, LandDialog } from "./ContextPanel.tsx";
import { parseDiff } from "./diff.ts";
import { AgentMessage } from "./Transcript.tsx";
import { Button, cx, DiffCount, duration, Hint, IconButton, STATUS_LABEL, StatusDot, useNow } from "./ui.tsx";

/**
 * One task tried by several agents, side by side: what each said, what each
 * changed, and a way to keep one. The others are discarded after.
 */
export function CompareScreen({ groupId }: { readonly groupId: string }) {
  const attempts = useStore(useShallow((s) => groupSessions(s.sessions, groupId)));
  const project = useStore((s) => s.projects.find((candidate) => candidate.id === attempts[0]?.projectId));
  const agents = useStore((s) => s.agents);
  const [discarding, setDiscarding] = useState(false);
  if (attempts.length === 0) return null;
  const first = attempts[0]!;
  const kept = attempts.find((session) => session.outcome === "merged");
  const rest = attempts.filter((session) => !session.outcome);

  const discardRest = async () => {
    setDiscarding(true);
    for (const session of rest) await discardSession(session.id);
    setDiscarding(false);
  };

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <header className="drag @container flex h-[52px] shrink-0 items-center gap-3 border-b border-line px-5">
        <Columns2 size={15} strokeWidth={1.75} className="shrink-0 text-ink3" />
        <h1 className="min-w-0 truncate text-[14px] font-semibold">{first.title}</h1>
        {project && (
          <span className="hidden shrink-0 items-center gap-1.5 rounded-ctl border border-line bg-sunk px-1.5 py-0.5 text-[12px] font-medium @xl:inline-flex">
            <Folder size={12} strokeWidth={2} className="text-ink3" />
            {project.name}
          </span>
        )}
        <span className="flex-1" />
        <span className="hidden shrink-0 text-[12px] text-ink3 @lg:inline">
          {attempts.length} attempts · each on its own branch from {first.baseBranch ?? "the same commit"}
        </span>
      </header>

      {kept && rest.length > 0 && (
        <div className="flex shrink-0 items-center gap-3 border-b border-line bg-sunk px-5 py-2.5 text-[13px]">
          <span className="min-w-0 flex-1">
            You kept the {agents.find((agent) => agent.id === kept.provider)?.label ?? kept.provider} attempt. The other {rest.length === 1 ? "one is" : `${rest.length} are`} still on {rest.length === 1 ? "its branch" : "their branches"}.
          </span>
          <Button size="sm" variant="secondary" disabled={discarding} onClick={() => void discardRest()}>
            {discarding ? "Discarding…" : rest.length === 1 ? "Discard it" : `Discard ${rest.length}`}
          </Button>
        </div>
      )}

      <div
        className="grid min-h-0 flex-1 divide-x divide-line"
        style={{ gridTemplateColumns: `repeat(${attempts.length}, minmax(0, 1fr))` }}
      >
        {attempts.map((session) => (
          <AttemptColumn key={session.id} session={session} decided={Boolean(kept)} />
        ))}
      </div>
    </div>
  );
}

function useAgentLabel(provider: string): string {
  return useStore((s) => s.agents.find((agent) => agent.id === provider)?.label ?? provider);
}

function AttemptColumn({ session, decided }: { readonly session: SessionView; readonly decided: boolean }) {
  const agent = useAgentLabel(session.provider);
  const transcript = useStore((s) => s.transcripts[session.id]);
  const version = useStore((s) => s.changesVersion[session.id] ?? 0);
  const now = useNow(1000, session.status === "working");
  const [tab, setTab] = useState<"summary" | "changes">("summary");
  const [changes, setChanges] = useState<ChangesView | undefined>();
  const [landing, setLanding] = useState(false);

  useEffect(() => {
    if (session.outcome) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void daemon.request("sessions.changes", { sessionId: session.id }).then(
        (result) => !cancelled && setChanges(result),
        () => undefined,
      );
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [session.id, version, session.outcome]);

  const files = useMemo(() => parseDiff(changes?.patch ?? ""), [changes]);
  const items = transcript?.items ?? [];
  const summary = items.findLast((item): item is Extract<TurnItem, { kind: "agent-message" }> => item.kind === "agent-message");
  const prompt = items.find((item) => item.kind === "user-message");
  const activity = items.at(-1);
  const busy = session.status === "working" || session.status === "needs-you";
  const changed = changes?.files.length ?? 0;

  return (
    <section className="flex min-h-0 min-w-0 flex-col" aria-label={`${agent} attempt`}>
      <div className="flex h-11 shrink-0 items-center gap-2.5 border-b border-line px-4">
        <StatusDot status={session.status} />
        <span className="min-w-0 truncate text-[13px] font-medium">
          {agent}
          {session.model && <span className="font-normal text-ink3"> · {session.model}</span>}
        </span>
        <span className="flex-1" />
        <span className="shrink-0 text-[12px] text-ink3 tabular">
          {session.status === "working" && session.turnStartedAt
            ? duration(now - session.turnStartedAt)
            : session.outcome === "merged"
              ? "Kept"
              : session.outcome === "discarded"
                ? "Discarded"
                : session.diff && session.diff.files > 0
                  ? <DiffCount added={session.diff.added} removed={session.diff.removed} />
                  : STATUS_LABEL[session.status]}
        </span>
        <IconButton label="Open this session" onClick={() => select({ kind: "session", id: session.id })}>
          <ArrowUpRight size={15} strokeWidth={1.75} />
        </IconButton>
      </div>

      {!session.outcome && (
        <div className="flex shrink-0 gap-1 px-3 pt-2.5">
          <Tab active={tab === "summary"} onClick={() => setTab("summary")}>
            Summary
          </Tab>
          <Tab active={tab === "changes"} onClick={() => setTab("changes")}>
            Changes
            {changed > 0 && <span className="ml-1.5 text-[11.5px] text-ink3 tabular">{changed}</span>}
          </Tab>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto">
        {session.outcome ? (
          <p className="px-5 py-8 text-center text-[13px] text-ink3">
            {session.outcome === "merged" ? `Landed on ${session.baseBranch}.` : "Discarded with its branch."}
          </p>
        ) : tab === "summary" ? (
          <div className="px-5 py-4">
            {session.status === "needs-you" ? (
              <Notice>
                {agent} is waiting for you.{" "}
                <button className="font-medium text-ink underline underline-offset-2" onClick={() => select({ kind: "session", id: session.id })}>
                  Open it
                </button>{" "}
                to answer.
              </Notice>
            ) : session.status === "failed" && session.lastFailure ? (
              <Notice>{session.lastFailure.message}</Notice>
            ) : null}
            {summary ? (
              <AgentMessage item={summary} />
            ) : session.status === "working" ? (
              <p className="shimmer text-[13px]">{activityLine(activity) || "Starting"}</p>
            ) : (
              <p className="text-[13px] text-ink3">No summary yet.</p>
            )}
            {changes && changes.files.length > 0 && (
              <div className="mt-5 border-t border-line pt-3">
                {changes.files.map((file) => (
                  <button
                    key={file.path}
                    onClick={() => setTab("changes")}
                    className="flex h-7 w-full items-center gap-2 rounded-ctl px-1.5 text-left hover:bg-hover"
                  >
                    <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{file.path}</span>
                    {file.binary ? <span className="text-[11.5px] text-ink3">binary</span> : <DiffCount added={file.added} removed={file.removed} />}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="selectable mt-2.5 border-t border-line">
            {files.map((file) => (
              <FileDiff key={file.path} file={file} sessionId={session.id} commentable={false} />
            ))}
            {files.length === 0 && <p className="px-5 py-8 text-center text-[13px] text-ink3">No changes yet.</p>}
          </div>
        )}
      </div>

      {!session.outcome && (
        <div className="flex shrink-0 items-center gap-2 border-t border-line px-4 py-2.5">
          <Hint label="Delete this attempt's worktree and branch">
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void discardSession(session.id)}
            >
              Discard
            </Button>
          </Hint>
          <span className="flex-1" />
          <Button
            size="sm"
            variant={decided ? "secondary" : "primary"}
            disabled={busy || changed === 0 || !session.baseBranch}
            onClick={() => setLanding(true)}
          >
            {decided ? `Land this too` : "Keep this one"}
          </Button>
        </div>
      )}

      <LandDialog
        open={landing}
        onOpenChange={setLanding}
        session={session}
        message={commitMessage(session.title, prompt?.kind === "user-message" ? prompt.text : undefined)}
        summary={`${changed} ${changed === 1 ? "file" : "files"} from ${agent}`}
      />
    </section>
  );
}

function activityLine(item: TurnItem | undefined): string {
  if (!item) return "";
  switch (item.kind) {
    case "command":
      return `Running ${item.command.split("\n")[0]}`;
    case "file-change":
      return `Editing ${item.changes.map((change) => change.path.split("/").at(-1)).join(", ")}`;
    case "tool-call":
      return item.title;
    case "reasoning":
      return "Thinking";
    case "web-search":
      return `Searching for ${item.query}`;
    default:
      return "Working";
  }
}

function Tab({ active, onClick, children }: { readonly active: boolean; readonly onClick: () => void; readonly children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={cx(
        "flex h-7 items-center rounded-ctl px-2.5 text-[13px] font-medium transition-colors",
        active ? "bg-sel text-ink" : "text-ink3 hover:text-ink",
      )}
    >
      {children}
    </button>
  );
}

function Notice({ children }: { readonly children: React.ReactNode }) {
  return <p className="mb-4 rounded-ctl border border-line-strong bg-sunk px-3 py-2 text-[12.5px] leading-[1.5]">{children}</p>;
}

