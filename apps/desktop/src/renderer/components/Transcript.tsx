import type { SessionView, TurnView } from "@harness/daemon";
import type { AgentRequest, Decision, FileChange, PlanStep, TurnItem } from "@harness/protocol";
import { AlertTriangle, ChevronRight, Circle, CircleCheck, CircleSlash, CircleX, RotateCcw } from "lucide-react";
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { daemon } from "../lib/daemon.ts";
import { attempt, focusChange, loadTranscript, toast, useLive, useStore, type Transcript as TranscriptData } from "../lib/store.ts";
import { Button, cx, Dialog, DiffCount, duration, Hint, Kbd, useNow } from "./ui.tsx";

// ---------------------------------------------------------------------------
// Grouping: a run of reads and searches collapses into one step.

const EXPLORE_TOOLS = new Set(["Read", "Glob", "Grep", "LS", "WebFetch", "WebSearch", "NotebookRead"]);

type Block =
  | { readonly kind: "item"; readonly item: TurnItem }
  | { readonly kind: "explore"; readonly id: string; readonly items: TurnItem[] }
  | { readonly kind: "request"; readonly request: AgentRequest };

function isExplore(item: TurnItem): boolean {
  return item.kind === "web-search" || (item.kind === "tool-call" && !item.server && EXPLORE_TOOLS.has(item.tool));
}

function blocksFor(items: TurnItem[], requests: AgentRequest[]): Block[] {
  const byItem = new Map<string, AgentRequest[]>();
  const loose: AgentRequest[] = [];
  for (const request of requests) {
    const itemId = request.itemId;
    if (itemId && items.some((item) => item.id === itemId)) byItem.set(itemId, [...(byItem.get(itemId) ?? []), request]);
    else loose.push(request);
  }
  const blocks: Block[] = [];
  for (const item of items) {
    if (item.parentId) continue; // Shown inside its subagent.
    const last = blocks.at(-1);
    // A question's card stands in for the tool call that asked it.
    const asks = item.kind === "tool-call" && item.tool === "AskUserQuestion";
    if (asks) {
      for (const request of byItem.get(item.id) ?? []) blocks.push({ kind: "request", request });
      continue;
    }
    if (isExplore(item)) {
      if (last?.kind === "explore") last.items.push(item);
      else blocks.push({ kind: "explore", id: item.id, items: [item] });
    } else {
      blocks.push({ kind: "item", item });
    }
    for (const request of byItem.get(item.id) ?? []) blocks.push({ kind: "request", request });
  }
  for (const request of loose) blocks.push({ kind: "request", request });
  return blocks;
}

function exploreSummary(items: TurnItem[]): string {
  let files = 0;
  let searches = 0;
  let fetches = 0;
  let lists = 0;
  for (const item of items) {
    if (item.kind === "web-search") searches++;
    else if (item.kind === "tool-call") {
      if (item.tool === "Read" || item.tool === "NotebookRead") files++;
      else if (item.tool === "Grep" || item.tool === "Glob" || item.tool === "WebSearch") searches++;
      else if (item.tool === "WebFetch") fetches++;
      else lists++;
    }
  }
  const times = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);
  const parts = [
    files > 0 && `read ${files} ${files === 1 ? "file" : "files"}`,
    lists > 0 && `listed ${lists === 1 ? "a folder" : `${lists} folders`}`,
    searches > 0 && `searched ${times(searches)}`,
    fetches > 0 && `fetched ${fetches === 1 ? "a page" : `${fetches} pages`}`,
  ].filter(Boolean) as string[];
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// ---------------------------------------------------------------------------

/** Paths inside the session's worktree read better relative to it. */
const Cwd = createContext("");
/** Whether the turn was stopped: a step cut off by that isn't a failure. */
const Stopped = createContext(false);

export function relativize(text: string, cwd: string): string {
  if (!cwd) return text;
  // macOS reaches /var and /tmp through /private, so paths come both ways. The
  // longer form goes first, or "/var/…" would match inside "/private/var/…".
  const roots = [cwd, cwd.startsWith("/private/") ? cwd.slice("/private".length) : `/private${cwd}`].sort((a, b) => b.length - a.length);
  let out = text;
  for (const root of roots) out = out.split(`${root}/`).join("").split(root).join(".");
  return out;
}

function useRel(): (text: string) => string {
  const cwd = useContext(Cwd);
  return (text) => relativize(text, cwd);
}

export function Transcript({ session, data }: { readonly session: SessionView; readonly data: TranscriptData }) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);

  // Stay pinned to the bottom while the agent writes, unless the user scrolled up.
  useLayoutEffect(() => {
    const element = scroller.current;
    const inner = content.current;
    if (!element || !inner) return;
    element.scrollTop = element.scrollHeight;
    atBottom.current = true;
    // Only scrolling up lets go of the bottom: growing content never does.
    let last = element.scrollTop;
    const onScroll = () => {
      const top = element.scrollTop;
      if (element.scrollHeight - top - element.clientHeight < 40) atBottom.current = true;
      else if (top < last - 2) atBottom.current = false;
      last = top;
    };
    const observer = new ResizeObserver(() => {
      if (atBottom.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(inner);
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", onScroll);
    };
  }, [session.id]);

  // A message you send brings you back to the bottom.
  const turnCount = data.turns.length;
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    atBottom.current = true;
    element.scrollTop = element.scrollHeight;
  }, [turnCount]);

  const requestsByTurn = useMemo(() => {
    const map = new Map<string, AgentRequest[]>();
    for (const request of Object.values(data.requests)) map.set(request.turnId, [...(map.get(request.turnId) ?? []), request]);
    return map;
  }, [data.requests]);

  return (
    <Cwd.Provider value={session.cwd}>
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
      <div ref={content} className="mx-auto w-full max-w-[720px] px-8 pb-10 pt-6">
        {data.turns.map((turn) => (
          <Turn
            key={turn.id}
            turn={turn}
            session={session}
            items={data.items.filter((item) => item.turnId === turn.id)}
            requests={requestsByTurn.get(turn.id) ?? []}
            plan={data.plans[turn.id]}
            last={turn === data.turns.at(-1)}
          />
        ))}
        {data.turns.length === 0 && session.status === "working" && (
          <p className="shimmer py-2 text-[13px]">Creating the worktree</p>
        )}
      </div>
    </div>
    </Cwd.Provider>
  );
}

const Turn = memo(function Turn({
  turn,
  session,
  items,
  requests,
  plan,
  last,
}: {
  readonly turn: TurnView;
  readonly session: SessionView;
  readonly items: TurnItem[];
  readonly requests: AgentRequest[];
  readonly plan: ReadonlyArray<PlanStep> | undefined;
  readonly last: boolean;
}) {
  const blocks = useMemo(() => blocksFor(items, requests), [items, requests]);
  const all = items;
  const prompt = items.find((item) => item.kind === "user-message" && !item.parentId);
  const busy = session.status === "working" || session.status === "needs-you";
  return (
    <Stopped.Provider value={turn.status === "interrupted"}>
    <section
      className={cx(
        "[content-visibility:auto] [contain-intrinsic-size:auto_400px] transition-opacity",
        turn.ordinal > 1 && "mt-8",
        turn.reverted && "opacity-50",
      )}
    >
      {turn.reverted && (
        <div className="mb-2 flex items-center gap-1.5 text-[12px] text-ink3">
          <RotateCcw size={12} /> Files reverted to before this message
        </div>
      )}
      <div className="flex flex-col gap-3">
        {blocks.map((block) =>
          block.kind === "item" ? (
            block.item === prompt && turn.revertible && !busy && !session.outcome ? (
              <div key={block.item.id} className="group relative">
                <ItemView item={block.item} all={all} session={session} />
                <RevertButton session={session} turn={turn} />
              </div>
            ) : (
              <ItemView key={block.item.id} item={block.item} all={all} session={session} />
            )
          ) : block.kind === "explore" ? (
            <ExploreGroup key={block.id} items={block.items} />
          ) : (
            <RequestView key={block.request.id} request={block.request} session={session} />
          ),
        )}
      </div>
      <TurnFooter turn={turn} session={session} last={last} step={plan?.find((candidate) => candidate.status === "in-progress")?.text} />
    </section>
    </Stopped.Provider>
  );
});

/** Puts the session's files back to how they were before this message. */
function RevertButton({ session, turn }: { readonly session: SessionView; readonly turn: TurnView }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const revert = async () => {
    setBusy(true);
    const result = await attempt(daemon.request("sessions.revert", { sessionId: session.id, turnId: turn.id }));
    setBusy(false);
    if (!result) return;
    setOpen(false);
    await loadTranscript(session.id);
    toast("Files reverted. The agent will be told with your next message.");
  };
  return (
    <>
      <Hint label="Revert files to before this message">
        <button
          onClick={() => setOpen(true)}
          aria-label="Revert files to before this message"
          className="absolute right-2 top-2 flex size-7 items-center justify-center rounded-ctl bg-sunk text-ink3 opacity-0 transition-opacity hover:bg-hover hover:text-ink focus-visible:opacity-100 group-hover:opacity-100"
        >
          <RotateCcw size={14} />
        </button>
      </Hint>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="Revert files to before this message?"
        description="Every file in this session's worktree goes back to how it was before you sent it. Changes from this message on are lost; the conversation stays, and the agent is told with your next message."
      >
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button variant="danger" disabled={busy} onClick={() => void revert()}>
            {busy ? "Reverting…" : "Revert files"}
          </Button>
        </div>
      </Dialog>
    </>
  );
}

// ---------------------------------------------------------------------------
// Items

const ItemView = memo(function ItemView({ item, all, session }: { readonly item: TurnItem; readonly all: TurnItem[]; readonly session: SessionView }) {
  const rel = useRel();
  switch (item.kind) {
    case "user-message":
      return (
        <div className="selectable rise whitespace-pre-wrap rounded-pop border border-line bg-sunk px-4 py-3 text-[14px] leading-[1.6]">
          {item.text}
        </div>
      );
    case "agent-message":
      return <AgentMessage item={item} />;
    case "reasoning":
      return <Reasoning item={item} />;
    case "command":
      return <CommandRow item={item} />;
    case "file-change":
      return <FileChangeRow item={item} />;
    case "tool-call":
      return (
        <Step
          status={item.status}
          title={<span className="truncate">{item.server ? `${item.server}: ${item.tool}` : rel(item.title)}</span>}
          detail={
            item.output || item.input ? (
              <pre className="selectable max-h-72 overflow-auto whitespace-pre-wrap rounded-ctl bg-sunk p-2.5 font-mono text-[12px] text-ink2">
                {item.output ?? JSON.stringify(item.input, null, 2)}
              </pre>
            ) : undefined
          }
        />
      );
    case "web-search":
      return <Step status={item.status} title={`Searched the web for “${item.query}”`} />;
    case "subagent": {
      const children = all.filter((child) => child.parentId === item.id);
      return (
        <Step
          status={item.status}
          title={
            <span className="truncate">
              Agent · {item.description}
              {children.length > 0 && <span className="text-ink3"> · {children.length} steps</span>}
            </span>
          }
          detail={
            children.length > 0 || item.result ? (
              <div className="flex flex-col gap-1 border-l border-line pl-3">
                {children.map((child) => (
                  <span key={child.id} className="truncate text-[12.5px] text-ink3">
                    {rel(stepTitle(child))}
                  </span>
                ))}
                {item.result && <div className="selectable mt-1 whitespace-pre-wrap text-[12.5px] text-ink2">{item.result}</div>}
              </div>
            ) : undefined
          }
        />
      );
    }
    case "error":
      return (
        <div className="selectable flex gap-2 rounded-pop border border-line bg-raised px-3 py-2.5 text-[13px]">
          <AlertTriangle size={15} className="mt-0.5 shrink-0 text-bad" />
          <span>{item.message}</span>
        </div>
      );
  }
});

function stepTitle(item: TurnItem): string {
  switch (item.kind) {
    case "command":
      return `Ran ${item.command}`;
    case "file-change":
      return item.changes.map((change) => `${changeVerb(change)} ${change.path}`).join(", ");
    case "tool-call":
      return item.title;
    case "web-search":
      return `Searched for ${item.query}`;
    case "agent-message":
    case "reasoning":
    case "user-message":
      return item.text.split("\n")[0] ?? "";
    case "subagent":
      return item.description;
    case "error":
      return item.message;
  }
}

export function AgentMessage({ item }: { readonly item: Extract<TurnItem, { kind: "agent-message" }> }) {
  const live = useLive((s) => s[item.id]);
  const text = item.status === "in-progress" ? (live ?? item.text) : item.text;
  if (!text.trim()) return null;
  return (
    <div className="prose selectable">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => (
            <a
              href={href}
              onClick={(event) => {
                event.preventDefault();
                if (href) void window.harness.openExternal(href);
              }}
            >
              {children}
            </a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

function Reasoning({ item }: { readonly item: Extract<TurnItem, { kind: "reasoning" }> }) {
  const [open, setOpen] = useState(false);
  const live = useLive((s) => s[item.id]);
  const text = item.status === "in-progress" ? (live ?? item.text) : item.text;
  if (item.status !== "in-progress" && !text.trim()) return null;
  return (
    <div>
      <button onClick={() => setOpen(!open)} className="flex items-center gap-1.5 text-[13px] text-ink3 hover:text-ink2">
        <ChevronRight size={13} className={cx("transition-transform duration-[120ms]", open && "rotate-90")} />
        <span className={item.status === "in-progress" ? "shimmer" : ""}>Thinking</span>
      </button>
      {open && text && (
        <div className="selectable mt-1.5 whitespace-pre-wrap border-l border-line pl-3 text-[13px] leading-[1.55] text-ink2">{text}</div>
      )}
    </div>
  );
}

function StepIcon({ status }: { readonly status: TurnItem["status"] }) {
  const stopped = useContext(Stopped);
  if (status === "failed" && stopped) return <CircleSlash size={14} className="text-ink3" strokeWidth={2} />;
  if (status === "in-progress") return <Circle size={13} className="pulse text-run" strokeWidth={2.5} />;
  if (status === "failed") return <CircleX size={14} className="text-bad" strokeWidth={2} />;
  if (status === "declined") return <CircleSlash size={14} className="text-ink3" strokeWidth={2} />;
  return <CircleCheck size={14} className="text-ink3" strokeWidth={2} />;
}

/** One line for a tool step, expandable when it has more to show. */
function Step({
  status,
  title,
  meta,
  detail,
  defaultOpen = false,
  onClick,
}: {
  readonly status: TurnItem["status"];
  readonly title: ReactNode;
  readonly meta?: ReactNode;
  readonly detail?: ReactNode;
  readonly defaultOpen?: boolean;
  readonly onClick?: () => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const expandable = detail !== undefined;
  return (
    <div className="rise">
      <button
        onClick={onClick ?? (() => expandable && setOpen(!open))}
        className={cx(
          "group flex h-7 w-full items-center gap-2 rounded-ctl text-left text-[13px] text-ink2",
          (expandable || onClick) && "hover:text-ink",
        )}
      >
        <StepIcon status={status} />
        <span className="flex min-w-0 flex-1 items-center gap-2">{title}</span>
        {meta}
        {expandable && (
          <ChevronRight size={13} className={cx("shrink-0 text-ink3 opacity-0 transition group-hover:opacity-100", open && "rotate-90 opacity-100")} />
        )}
      </button>
      {open && detail && <div className="mt-1 pl-[22px]">{detail}</div>}
    </div>
  );
}

function ExploreGroup({ items }: { readonly items: TurnItem[] }) {
  const rel = useRel();
  const status = items.some((item) => item.status === "in-progress") ? "in-progress" : "completed";
  return (
    <Step
      status={status}
      title={<span className="truncate">{exploreSummary(items)}</span>}
      detail={
        <div className="flex flex-col gap-0.5 border-l border-line pl-3">
          {items.map((item) => (
            <span key={item.id} className="truncate font-mono text-[12px] text-ink3">
              {rel(stepTitle(item))}
            </span>
          ))}
        </div>
      }
    />
  );
}

function tail(text: string, lines: number): string {
  const all = text.replace(/\s+$/, "").split("\n");
  return all.slice(-lines).join("\n");
}

function CommandRow({ item }: { readonly item: Extract<TurnItem, { kind: "command" }> }) {
  const live = useLive((s) => s[item.id]);
  const running = item.status === "in-progress";
  const output = running ? (live ?? item.output) : item.output;
  const failed = item.exitCode !== undefined && item.exitCode !== 0;
  return (
    <div>
      <Step
        status={failed ? "failed" : item.status}
        title={
          <>
            <span className="shrink-0">{running ? "Running" : item.status === "declined" ? "Declined" : "Ran"}</span>
            <code className="min-w-0 truncate font-mono text-[12.5px] text-ink">{item.command}</code>
          </>
        }
        meta={failed ? <span className="shrink-0 text-[12px] text-bad">exit {item.exitCode}</span> : undefined}
        detail={
          output && !running ? (
            <pre className="selectable max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-ctl border border-line bg-sunk p-2.5 font-mono text-[12px] leading-[1.5] text-ink2">
              {output}
            </pre>
          ) : undefined
        }
      />
      {running && <LiveTail itemId={item.id} />}
    </div>
  );
}

/** While a command runs, its last few lines show under it. */
function LiveTail({ itemId }: { readonly itemId: string }) {
  const live = useLive((s) => s[itemId]);
  if (!live) return null;
  return (
    <pre className="ml-[22px] mt-1 max-h-[7.5em] overflow-hidden whitespace-pre-wrap rounded-ctl bg-sunk px-2.5 py-1.5 font-mono text-[12px] leading-[1.5] text-ink3">
      {tail(live, 5)}
    </pre>
  );
}

function changeVerb(change: FileChange): string {
  return change.kind === "add" ? "Created" : change.kind === "delete" ? "Deleted" : change.kind === "rename" ? "Renamed" : "Edited";
}

function diffCounts(diff: string | undefined): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of (diff ?? "").split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  return { added, removed };
}

function FileChangeRow({ item }: { readonly item: Extract<TurnItem, { kind: "file-change" }> }) {
  const rel = useRel();
  return (
    <div className="flex flex-col">
      {item.changes.map((change) => {
        const counts = diffCounts(change.diff);
        return (
          <Step
            key={change.path}
            status={item.status}
            onClick={() => focusChange(rel(change.path))}
            title={
              <>
                <span className="shrink-0">{item.status === "declined" ? "Declined" : changeVerb(change)}</span>
                <code className="min-w-0 truncate font-mono text-[12.5px] text-ink">
                  {rel(change.path)}
                  {change.movePath ? ` → ${rel(change.movePath)}` : ""}
                </code>
              </>
            }
            meta={<DiffCount added={counts.added} removed={counts.removed} className="shrink-0" />}
          />
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Requests

function agentLabel(provider: string): string {
  return useStore.getState().agents.find((agent) => agent.id === provider)?.label ?? provider;
}

function RequestView({ request, session }: { readonly request: AgentRequest; readonly session: SessionView }) {
  if (request.kind === "question") return <QuestionCard request={request} session={session} />;
  if (request.status === "pending") return <ApprovalCard request={request} session={session} />;
  return <ResolvedRequest request={request} />;
}

function ResolvedRequest({ request }: { readonly request: Extract<AgentRequest, { kind: "approval" }> }) {
  const rel = useRel();
  const outcome =
    request.status === "cancelled"
      ? "Cancelled"
      : request.decision === "accept"
        ? "Allowed once"
        : request.decision === "accept-for-session"
          ? "Allowed for this session"
          : request.decision === "cancel"
            ? "Stopped"
            : "Denied";
  return (
    <div className="-mt-1.5 flex h-5 items-center gap-1.5 pl-[22px] text-[12px] text-ink3">
      <span className="shrink-0 whitespace-nowrap">{outcome}</span>
      <span className="min-w-0 truncate font-mono text-[11.5px]">· {rel(request.command ?? request.paths?.join(", ") ?? request.title)}</span>
    </div>
  );
}

const answered = new Set<string>();

/** Sends an answer once: a request stays on screen until the agent moves on, and keys repeat. */
export function respond(sessionId: string, request: AgentRequest, answer: { decision: Decision; note?: string } | { answers: Record<string, string[]> }) {
  if (answered.has(request.id)) return;
  answered.add(request.id);
  daemon.request("sessions.respond", { sessionId, requestId: request.id, answer }).catch((error: Error) => {
    answered.delete(request.id);
    toast(error.message, "error");
  });
}

function ApprovalCard({ request, session }: { readonly request: Extract<AgentRequest, { kind: "approval" }>; readonly session: SessionView }) {
  const [noting, setNoting] = useState(false);
  const [note, setNote] = useState("");
  const canAlways = request.options.includes("accept-for-session");
  const rel = useRel();
  const subject = request.command ?? (request.paths ? rel(request.paths.join("\n")) : undefined);
  const title = request.title.replace(/^Claude\b/, agentLabel(session.provider));
  return (
    <div className="rise rounded-pop border border-line-strong bg-raised p-4 shadow-[0_1px_0_var(--line)]" data-pending-approval={request.id}>
      <div className="flex items-center gap-2 text-[13.5px] font-medium">
        <span className="size-2 rounded-full bg-ask" />
        {title}
      </div>
      {subject && (
        <pre className="selectable mt-3 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-ctl border border-line bg-sunk px-3 py-2 font-mono text-[12.5px] leading-[1.5]">
          {subject}
        </pre>
      )}
      {request.reason && <p className="selectable mt-2 text-[12.5px] text-ink2">{request.reason}</p>}
      <p className="mt-2 text-[12px] text-ink3">
        In <span className="font-mono">{session.branch ?? session.cwd}</span>
      </p>
      {noting ? (
        <form
          className="mt-3 flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            respond(session.id, request, { decision: "decline", ...(note.trim() ? { note: note.trim() } : {}) });
          }}
        >
          <textarea
            autoFocus
            value={note}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
              if (event.key === "Escape") setNoting(false);
            }}
            placeholder="Tell the agent what to do instead"
            rows={2}
            className="selectable w-full resize-none rounded-ctl border border-line-strong bg-bg px-2.5 py-2 text-[13px] outline-none focus:border-ink3"
          />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setNoting(false)}>
              Back
            </Button>
            <Button type="submit" variant="primary">
              Deny with note
            </Button>
          </div>
        </form>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button variant="primary" onClick={() => respond(session.id, request, { decision: "accept" })}>
            Allow once <Kbd className="text-bg/60">↵</Kbd>
          </Button>
          {canAlways && (
            <Button onClick={() => respond(session.id, request, { decision: "accept-for-session" })}>
              Allow for this session <Kbd>A</Kbd>
            </Button>
          )}
          <Button onClick={() => respond(session.id, request, { decision: "decline" })}>
            Deny <Kbd>Esc</Kbd>
          </Button>
          <button onClick={() => setNoting(true)} className="ml-1 text-[12.5px] text-ink3 hover:text-ink">
            Deny with a note…
          </button>
        </div>
      )}
    </div>
  );
}

function QuestionCard({ request, session }: { readonly request: Extract<AgentRequest, { kind: "question" }>; readonly session: SessionView }) {
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  if (request.status !== "pending") {
    return (
      <div className="flex flex-col gap-1 pl-[22px] text-[12.5px] text-ink3">
        {request.questions.map((question) => (
          <span key={question.id} className="truncate">
            {question.text} · <span className="text-ink2">{request.answers?.[question.id]?.join(", ") ?? "No answer"}</span>
          </span>
        ))}
      </div>
    );
  }
  const answers = () =>
    Object.fromEntries(
      request.questions.map((question) => {
        const extra = other[question.id]?.trim();
        return [question.id, [...(picked[question.id] ?? []), ...(extra ? [extra] : [])]];
      }),
    );
  const complete = request.questions.every((question) => (answers()[question.id] ?? []).length > 0);
  return (
    <div className="rise rounded-pop border border-line-strong bg-raised p-4" data-pending-question={request.id}>
      <div className="flex items-center gap-2 text-[13.5px] font-medium">
        <span className="size-2 rounded-full bg-ask" />
        {agentLabel(session.provider)} has {request.questions.length === 1 ? "a question" : "questions"}
      </div>
      {request.questions.map((question) => (
        <fieldset key={question.id} className="mt-4">
          {question.header && <legend className="mb-1 text-[11.5px] font-medium uppercase tracking-wide text-ink3">{question.header}</legend>}
          <p className="selectable text-[13.5px]">{question.text}</p>
          <div className="mt-2 flex flex-col gap-1.5">
            {question.options.map((option) => {
              const chosen = picked[question.id]?.includes(option.label) ?? false;
              return (
                <button
                  key={option.label}
                  onClick={() =>
                    setPicked((current) => {
                      const list = current[question.id] ?? [];
                      const next = question.multiSelect
                        ? chosen
                          ? list.filter((label) => label !== option.label)
                          : [...list, option.label]
                        : [option.label];
                      return { ...current, [question.id]: next };
                    })
                  }
                  className={cx(
                    "flex flex-col items-start rounded-ctl border px-3 py-2 text-left transition-colors",
                    chosen ? "border-ink bg-sel" : "border-line hover:bg-hover",
                  )}
                >
                  <span className="text-[13px] font-medium">{option.label}</span>
                  {option.description && <span className="text-[12px] text-ink2">{option.description}</span>}
                </button>
              );
            })}
            <input
              value={other[question.id] ?? ""}
              onChange={(event) => setOther((current) => ({ ...current, [question.id]: event.target.value }))}
              placeholder="Something else"
              className="selectable h-8 rounded-ctl border border-line bg-bg px-3 text-[13px] outline-none focus:border-ink3"
            />
          </div>
        </fieldset>
      ))}
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="primary" disabled={!complete} onClick={() => respond(session.id, request, { answers: answers() })}>
          Answer
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Turn footer: working, stopped, or failed with a next step.

function TurnFooter({
  turn,
  session,
  last,
  step,
}: {
  readonly turn: TurnView;
  readonly session: SessionView;
  readonly last: boolean;
  readonly step: string | undefined;
}) {
  const now = useNow(1000, turn.status === "running");
  if (turn.status === "running") {
    const waiting = session.status === "needs-you";
    return (
      <div className="mt-4 flex h-6 items-center gap-2 text-[12.5px] text-ink3">
        <span className={cx("shrink-0", waiting ? "text-ask" : "shimmer font-medium")}>{waiting ? "Waiting for you" : "Working"}</span>
        {step && !waiting && <span className="min-w-0 truncate text-ink2">{step}</span>}
        <span className="shrink-0 tabular">{duration(now - turn.startedAt)}</span>
        {!waiting && (
          <>
            <span>·</span>
            <span className="shrink-0">
              <Kbd>Esc</Kbd> to stop
            </span>
          </>
        )}
      </div>
    );
  }
  if (turn.status === "interrupted") {
    return <div className="mt-3 text-[12.5px] text-ink3">Stopped{turn.failure ? `: ${turn.failure.message}` : ""}</div>;
  }
  if (turn.status === "failed" && turn.failure) {
    return <FailureCard failure={turn.failure} session={session} last={last} />;
  }
  if (turn.endedAt && last) {
    return <div className="mt-4 text-[12px] text-ink3 tabular">Worked for {duration(turn.endedAt - turn.startedAt)}</div>;
  }
  return null;
}

function FailureCard({ failure, session, last }: { readonly failure: NonNullable<TurnView["failure"]>; readonly session: SessionView; readonly last: boolean }) {
  const agent = agentLabel(session.provider);
  const next =
    failure.kind === "auth"
      ? `${agent} isn't signed in. Sign in from the agents panel, then send your message again.`
      : failure.kind === "usage-limit"
        ? failure.resetsAt
          ? `Your plan's usage limit resets at ${new Date(failure.resetsAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`
          : "You've reached your plan's usage limit."
        : failure.kind === "process-exit"
          ? `${agent} stopped unexpectedly. Send a message to pick up where it left off.`
          : failure.kind === "network"
            ? "The connection dropped. Send a message to try again."
            : "Send a message to try again.";
  return (
    <div className={cx("mt-4 rounded-pop border border-line bg-raised px-4 py-3", !last && "opacity-70")}>
      <div className="flex items-center gap-2 text-[13.5px] font-medium">
        <span className="size-2 rounded-full bg-bad" />
        {agent} stopped
      </div>
      <p className="selectable mt-1.5 text-[13px] text-ink2">{failure.message}</p>
      <p className="mt-1 text-[13px]">{next}</p>
    </div>
  );
}

/** Keyboard for the pending approval: ↵ allows, A always allows, Esc denies. */
export function useApprovalKeys(session: SessionView | undefined, data: TranscriptData | undefined): AgentRequest | undefined {
  const pending = data
    ? Object.values(data.requests).find((request) => request.kind === "approval" && request.status === "pending")
    : undefined;
  useEffect(() => {
    if (!session || !pending || pending.kind !== "approval") return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      // Keys typed into a terminal belong to its shell, never to the agent's request.
      if (target?.closest(".xterm")) return;
      const typing = target?.closest("textarea, input") as HTMLTextAreaElement | HTMLInputElement | null;
      if (typing && typing.value.trim() !== "") return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Enter") respond(session.id, pending, { decision: "accept" });
      else if ((event.key === "a" || event.key === "A") && !typing && pending.options.includes("accept-for-session"))
        respond(session.id, pending, { decision: "accept-for-session" });
      else if (event.key === "Escape") respond(session.id, pending, { decision: "decline" });
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [session, pending]);
  return pending;
}
