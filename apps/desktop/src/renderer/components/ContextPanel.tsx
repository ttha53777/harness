import type { ChangesView, SessionView } from "@harness/daemon";
import type { PlanStep } from "@harness/protocol";
import { Check, ChevronDown, Maximize2, Minimize2, X } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";

import { daemon } from "../lib/daemon.ts";
import { setComments, togglePanel, useStore, type ReviewComment, type Transcript } from "../lib/store.ts";
import { discardSession, landSession } from "./actions.ts";
import { parseDiff, type DiffFile } from "./diff.ts";
import { AddCommentButton, CommentEditor, CommentNote, CommentsBar, lineAnchor, newComment, useComments } from "./Comments.tsx";
import { OverlapNotice, sharedFiles } from "./Overlaps.tsx";
import { PullRequestDialog, pullRequestBody, PushDialog } from "./PullRequest.tsx";
import { Button, cx, Dialog, DiffCount, IconButton, Menu, MENU_ITEM, POPOVER } from "./ui.tsx";

export function ContextPanel({
  session,
  transcript,
  wide,
  onWide,
}: {
  readonly session: SessionView;
  readonly transcript: Transcript | undefined;
  readonly wide: boolean;
  readonly onWide: (wide: boolean) => void;
}) {
  const tab = useStore((s) => s.panelTab);
  const plan = useMemo(() => {
    if (!transcript) return undefined;
    for (const turn of [...transcript.turns].reverse()) if (transcript.plans[turn.id]?.length) return transcript.plans[turn.id];
    return undefined;
  }, [transcript]);
  const done = plan?.filter((step) => step.status === "completed").length ?? 0;

  // A plan appearing while the agent works is worth seeing; Changes takes over when it's ready.
  const hasPlan = Boolean(plan);
  useEffect(() => {
    if (hasPlan && session.status === "working" && !(session.diff && session.diff.files > 0)) useStore.setState({ panelTab: "plan" });
  }, [hasPlan, session.id]);

  return (
    <aside
      className="flex h-full shrink-0 flex-col border-l border-line bg-bg transition-[width] duration-[180ms] ease-out"
      style={{ width: wide ? "min(62%, 1100px)" : 440 }}
    >
      <div className="drag flex h-[52px] shrink-0 items-center gap-1 border-b border-line px-3">
        <TabButton active={tab === "changes"} onClick={() => useStore.setState({ panelTab: "changes" })}>
          Changes
          {!session.outcome && session.diff && session.diff.files > 0 && <DiffCount added={session.diff.added} removed={session.diff.removed} className="ml-1.5" />}
        </TabButton>
        {plan && (
          <TabButton active={tab === "plan"} onClick={() => useStore.setState({ panelTab: "plan" })}>
            Plan
            <span className="ml-1.5 text-[11.5px] text-ink3 tabular">
              {done} of {plan.length}
            </span>
          </TabButton>
        )}
        <span className="flex-1" />
        <IconButton label={wide ? "Narrow (⌘R)" : "Review (⌘R)"} className="no-drag" onClick={() => onWide(!wide)}>
          {wide ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </IconButton>
        <IconButton label="Close panel (⌘\)" className="no-drag" onClick={() => togglePanel(false)}>
          <X size={15} />
        </IconButton>
      </div>
      {tab === "plan" && plan ? <PlanView steps={plan} /> : <Changes session={session} prompt={firstPrompt(transcript)} summary={lastSummary(transcript)} />}
    </aside>
  );
}

function lastSummary(transcript: Transcript | undefined): string | undefined {
  const item = transcript?.items.findLast((candidate) => candidate.kind === "agent-message");
  return item?.kind === "agent-message" ? item.text : undefined;
}

function firstPrompt(transcript: Transcript | undefined): string | undefined {
  const item = transcript?.items.find((candidate) => candidate.kind === "user-message");
  return item?.kind === "user-message" ? item.text : undefined;
}

/**
 * The default commit message: the session's title, or when that was cut short,
 * the prompt's first line clipped at a word, with the whole prompt as the body.
 */
export function commitMessage(title: string, prompt: string | undefined): string {
  if (!prompt || !title.endsWith("…")) return title;
  const text = prompt.trim();
  const first = text.split("\n")[0]!.trim();
  let subject = first;
  if (subject.length > 72) {
    const cut = subject.slice(0, 72);
    subject = cut.slice(0, Math.max(cut.lastIndexOf(" "), 40)).replace(/[\s,.;:]+$/, "");
  }
  return subject === text ? subject : `${subject}\n\n${text}`;
}

function TabButton({ active, onClick, children }: { readonly active: boolean; readonly onClick: () => void; readonly children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className={cx(
        "no-drag flex h-7 items-center rounded-ctl px-2.5 text-[13px] font-medium transition-colors",
        active ? "bg-sel text-ink" : "text-ink3 hover:text-ink",
      )}
    >
      {children}
    </button>
  );
}

function PlanView({ steps }: { readonly steps: ReadonlyArray<PlanStep> }) {
  return (
    <ol className="flex flex-col gap-0.5 overflow-y-auto p-4">
      {steps.map((step, index) => (
        <li key={index} className="flex items-start gap-2.5 py-1 text-[13px]">
          <span className="mt-[3px] flex size-4 shrink-0 items-center justify-center">
            {step.status === "completed" ? (
              <Check size={14} className="text-ink3" strokeWidth={2.25} />
            ) : step.status === "in-progress" ? (
              <span className="pulse size-2 rounded-full bg-run" />
            ) : (
              <span className="size-2 rounded-full border-[1.5px] border-ink3" />
            )}
          </span>
          <span className={cx(step.status === "completed" ? "text-ink3" : step.status === "in-progress" ? "font-medium text-ink" : "text-ink2")}>
            {step.text}
          </span>
        </li>
      ))}
    </ol>
  );
}

// ---------------------------------------------------------------------------
// Changes

function Changes({
  session,
  prompt,
  summary: agentSummary,
}: {
  readonly session: SessionView;
  readonly prompt: string | undefined;
  readonly summary: string | undefined;
}) {
  const version = useStore((s) => s.changesVersion[session.id] ?? 0);
  const focus = useStore((s) => s.changesFile);
  const [changes, setChanges] = useState<ChangesView | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [landing, setLanding] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [opening, setOpening] = useState(false);
  const [pushing, setPushing] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      daemon.request("sessions.changes", { sessionId: session.id }).then(
        (result) => !cancelled && (setChanges(result), setError(undefined)),
        (failure: Error) => !cancelled && setError(failure.message),
      );
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [session.id, version]);

  const files = useMemo(() => parseDiff(changes?.patch ?? ""), [changes]);
  const shared = useMemo(() => sharedFiles(session), [session]);

  useEffect(() => {
    if (!focus || !scroller.current) return;
    const target = scroller.current.querySelector(`[data-file="${CSS.escape(focus)}"]`);
    target?.scrollIntoView({ block: "start" });
  }, [focus, files]);

  if (session.outcome) {
    return (
      <Empty>
        {session.outcome === "merged" ? `These changes landed on ${session.baseBranch}.` : "This session was discarded."}
      </Empty>
    );
  }
  if (error) return <Empty>{error}</Empty>;
  if (!changes) return <Empty>{" "}</Empty>;

  const busy = session.status === "working" || session.status === "needs-you";
  const total = changes.files.reduce((sum, file) => ({ added: sum.added + file.added, removed: sum.removed + file.removed }), { added: 0, removed: 0 });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-line px-3 py-2.5">
        <span className="min-w-0 flex-1 truncate text-[12px] text-ink3">
          {changes.files.length === 0 ? "No changes yet" : `${changes.files.length} ${changes.files.length === 1 ? "file" : "files"} changed`}
          {session.branch && <span className="font-mono"> · {session.branch}</span>}
        </span>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDiscarding(true)}>
          Discard
        </Button>
        <ShipButton
          session={session}
          disabled={busy || !session.baseBranch}
          empty={changes.files.length === 0}
          onLand={() => setLanding(true)}
          onOpenPr={() => setOpening(true)}
          onPush={() => setPushing(true)}
        />
      </div>

      <OverlapNotice session={session} />

      {changes.files.length > 0 && (
        <div className="max-h-[30%] shrink-0 overflow-y-auto border-b border-line py-1">
          {changes.files.map((file) => (
            <button
              key={file.path}
              onClick={() => useStore.setState({ changesFile: file.path })}
              className={cx("flex h-7 w-full items-center gap-2 px-3 text-left hover:bg-hover", focus === file.path && "bg-sel")}
            >
              <FilePath path={file.path} />
              {shared.has(file.path) && (
                <span
                  title={`${shared.get(file.path)!.conflict ? "Conflicts with" : "Also changed by"} ${shared.get(file.path)!.with.join(", ")}`}
                  className={cx("shrink-0 text-[11px]", shared.get(file.path)!.conflict ? "font-medium text-ink" : "text-ink3")}
                >
                  {shared.get(file.path)!.conflict ? "conflict" : "shared"}
                </span>
              )}
              {file.binary ? <span className="text-[11.5px] text-ink3">binary</span> : <DiffCount added={file.added} removed={file.removed} />}
            </button>
          ))}
        </div>
      )}

      <div ref={scroller} className="selectable min-h-0 flex-1 overflow-auto">
        {files.map((file) => (
          <FileDiff key={file.path} file={file} sessionId={session.id} commentable={!session.outcome} />
        ))}
        {changes.files.length === 0 && <Empty>The agent hasn't changed any files in this session yet.</Empty>}
      </div>

      <CommentsBar session={session} />

      <LandDialog
        open={landing}
        onOpenChange={setLanding}
        session={session}
        message={commitMessage(session.title, prompt)}
        summary={`${changes.files.length} ${changes.files.length === 1 ? "file" : "files"}, +${total.added} −${total.removed}`}
      />
      <PullRequestDialog
        open={opening}
        onOpenChange={setOpening}
        session={session}
        title={commitMessage(session.title, prompt).split("\n")[0]!}
        body={pullRequestBody(agentSummary, prompt)}
      />
      {session.pr && <PushDialog open={pushing} onOpenChange={setPushing} session={session} />}
      <Dialog
        open={discarding}
        onOpenChange={setDiscarding}
        title="Discard this session?"
        description={`The worktree and the ${session.branch ?? "session"} branch are deleted, with every change in them. This can't be undone.`}
      >
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setDiscarding(false)}>
            Cancel
          </Button>
          <Button
            variant="danger"
            onClick={() => void discardSession(session.id).then((ok) => ok && setDiscarding(false))}
          >
            Discard
          </Button>
        </div>
      </Dialog>
    </div>
  );
}

/**
 * How a session's work leaves Harness: landed straight on its base branch, or
 * pushed as a pull request. With a pull request open, pushing comes first.
 */
function ShipButton({
  session,
  disabled,
  empty,
  onLand,
  onOpenPr,
  onPush,
}: {
  readonly session: SessionView;
  readonly disabled: boolean;
  readonly empty: boolean;
  readonly onLand: () => void;
  readonly onOpenPr: () => void;
  readonly onPush: () => void;
}) {
  const pr = session.pr && session.pr.state !== "closed" ? session.pr : null;
  const base = session.baseBranch ?? "base";
  const main = pr
    ? { label: pr.unpushed ? `Push to #${pr.number}` : `Pushed to #${pr.number}`, run: onPush, off: !pr.unpushed || pr.state === "merged" }
    : { label: `Land on ${base}`, run: onLand, off: empty };
  return (
    <div className="flex">
      <Button size="sm" variant="primary" className="rounded-r-none" disabled={disabled || main.off} onClick={main.run}>
        {main.label}
      </Button>
      <Menu.Root>
        <Menu.Trigger
          disabled={disabled}
          aria-label="More ways to ship"
          className="flex h-6 w-5 items-center justify-center rounded-r-ctl border-l border-bg/25 bg-ink text-bg outline-none hover:bg-ink/85 disabled:pointer-events-none disabled:opacity-45"
        >
          <ChevronDown size={12} strokeWidth={2.25} />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content align="end" sideOffset={6} className={POPOVER}>
            {pr ? (
              <>
                <Menu.Item className={MENU_ITEM} onSelect={() => void window.harness.openExternal(pr.url)}>
                  View #{pr.number} on GitHub
                </Menu.Item>
                <Menu.Item className={MENU_ITEM} disabled={empty} onSelect={onLand}>
                  Land on {base} instead
                </Menu.Item>
              </>
            ) : (
              <>
                <Menu.Item className={MENU_ITEM} disabled={empty} onSelect={onLand}>
                  <span className="flex flex-col">
                    <span>Land on {base}</span>
                    <span className="text-[12px] text-ink3">One commit on your branch, here on this Mac</span>
                  </span>
                </Menu.Item>
                <Menu.Item className={MENU_ITEM} disabled={empty} onSelect={onOpenPr}>
                  <span className="flex flex-col">
                    <span>Open pull request…</span>
                    <span className="text-[12px] text-ink3">Push the branch and open it on GitHub</span>
                  </span>
                </Menu.Item>
              </>
            )}
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
    </div>
  );
}

export function LandDialog({
  open,
  onOpenChange,
  session,
  message: initial,
  summary,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly session: SessionView;
  readonly message: string;
  readonly summary: string;
}) {
  const [message, setMessage] = useState(initial);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setMessage(initial);
  }, [open, initial]);
  const land = async () => {
    if (!message.trim() || busy) return;
    setBusy(true);
    const ok = await landSession(session.id, message.trim());
    setBusy(false);
    if (ok) onOpenChange(false);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Land on ${session.baseBranch}`}
      description={`Squashes ${summary} into one commit on ${session.baseBranch}, then removes the worktree.`}
      width={520}
    >
      {session.baseConflicts.length > 0 ? (
        <p className="mb-3 rounded-ctl border border-line-strong bg-sunk px-3 py-2 text-[12.5px] leading-[1.5]">
          {session.baseBranch} has moved on and conflicts with this session in {session.baseConflicts.join(", ")}. Landing will fail until the agent brings
          it in.
        </p>
      ) : session.overlaps.some((o) => (o.conflicts?.length ?? 0) > 0) ? (
        <p className="mb-3 rounded-ctl border border-line-strong bg-sunk px-3 py-2 text-[12.5px] leading-[1.5]">
          Another open session changes the same lines. Landing this one first means that session's agent will have to resolve the conflict.
        </p>
      ) : null}
      <label className="text-[12px] font-medium text-ink2" htmlFor="land-message">
        Commit message
      </label>
      <textarea
        id="land-message"
        autoFocus
        value={message}
        onChange={(event) => setMessage(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void land();
        }}
        rows={4}
        className="selectable mt-1.5 w-full resize-none rounded-ctl border border-line-strong bg-bg px-3 py-2 font-mono text-[12.5px] leading-[1.5] outline-none focus:border-ink3"
      />
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="ghost" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button variant="primary" disabled={!message.trim() || busy} onClick={() => void land()}>
          {busy ? "Landing…" : "Land"} <span className="text-bg/60">⌘↵</span>
        </Button>
      </div>
    </Dialog>
  );
}

function FilePath({ path }: { readonly path: string }) {
  const slash = path.lastIndexOf("/");
  return (
    <span className="min-w-0 flex-1 truncate font-mono text-[12px]">
      {slash >= 0 && <span className="text-ink3">{path.slice(0, slash + 1)}</span>}
      <span className="text-ink">{path.slice(slash + 1)}</span>
    </span>
  );
}

interface LineComments {
  readonly sessionId: string;
  readonly path: string;
  readonly commentable: boolean;
  readonly comments: ReadonlyArray<ReviewComment>;
  readonly writing: string | null;
  readonly setWriting: (key: string | null) => void;
}

export const FileDiff = memo(function FileDiff({
  file,
  sessionId,
  commentable,
}: {
  readonly file: DiffFile;
  readonly sessionId: string;
  readonly commentable: boolean;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const all = useComments(sessionId);
  const comments = useMemo(() => all.filter((comment) => comment.path === file.path), [all, file.path]);
  const [writing, setWriting] = useState<string | null>(null);
  const context: LineComments = { sessionId, path: file.path, commentable, comments, writing, setWriting };
  const label = file.status === "added" ? "New" : file.status === "deleted" ? "Deleted" : file.status === "renamed" ? `From ${file.oldPath}` : "";
  return (
    <section data-file={file.path} className="border-b border-line">
      <button
        onClick={() => setCollapsed(!collapsed)}
        className="sticky left-0 top-0 z-10 flex h-8 w-full items-center gap-2 border-b border-line bg-side/95 px-3 text-left backdrop-blur"
      >
        <FilePath path={file.path} />
        {label && <span className="truncate text-[11.5px] text-ink3">{label}</span>}
        {comments.length > 0 && (
          <span className="ml-auto shrink-0 text-[11.5px] text-ink3">
            {comments.length} {comments.length === 1 ? "comment" : "comments"}
          </span>
        )}
      </button>
      {!collapsed &&
        (file.binary ? (
          <p className="px-3 py-2 text-[12px] text-ink3">Binary file</p>
        ) : (
          <table className="w-max min-w-full border-collapse font-mono text-[12px] leading-[1.6]">
            <tbody>
              {file.hunks.map((hunk, index) => (
                <Hunk key={index} hunk={hunk} first={index === 0} comments={context} />
              ))}
            </tbody>
          </table>
        ))}
    </section>
  );
});

function Hunk({ hunk, first, comments }: { readonly hunk: DiffFile["hunks"][number]; readonly first: boolean; readonly comments: LineComments }) {
  return (
    <>
      {(!first || hunk.header) && (
        <tr>
          <td colSpan={3} className="bg-sunk px-3 py-0.5 text-[11.5px] text-ink3">
            {hunk.header || "⋯"}
          </td>
        </tr>
      )}
      {hunk.lines.map((line, index) =>
        line.type === "note" ? (
          <tr key={index}>
            <td colSpan={3} className="px-3 text-[11px] text-ink3">
              {line.text}
            </td>
          </tr>
        ) : (
          <DiffRow key={index} line={line} comments={comments} />
        ),
      )}
    </>
  );
}

function DiffRow({ line, comments }: { readonly line: DiffFile["hunks"][number]["lines"][number]; readonly comments: LineComments }) {
  const anchor = lineAnchor(line);
  const key = anchor ? `${anchor.side}:${anchor.line}` : null;
  const notes = anchor ? comments.comments.filter((c) => c.side === anchor.side && c.line === anchor.line) : [];
  const writing = key !== null && comments.writing === key;
  return (
    <>
      <tr className={cx("group/line", line.type === "add" ? "bg-add" : line.type === "del" ? "bg-del" : "")}>
        <td className="relative w-[1%] select-none whitespace-nowrap px-2 text-right align-top text-ink3/70">
          {comments.commentable && key && <AddCommentButton onClick={() => comments.setWriting(key)} />}
          {line.oldNo ?? ""}
        </td>
        <td className="w-[1%] select-none whitespace-nowrap pr-2 text-right align-top text-ink3/70">{line.newNo ?? ""}</td>
        <td className="whitespace-pre pr-4 align-top">
          <span className={cx("mr-1.5 select-none", line.type === "add" ? "text-ok" : line.type === "del" ? "text-bad" : "text-transparent")}>
            {line.type === "add" ? "+" : line.type === "del" ? "−" : " "}
          </span>
          {line.text}
        </td>
      </tr>
      {(notes.length > 0 || writing) && (
        <tr>
          {/* Sticks to the panel's left edge so long lines don't push comments out of view. */}
          <td colSpan={3} className="p-0">
            <div className="sticky left-0 max-w-[560px]">
              {notes.map((comment) => (
                <CommentNote key={comment.id} sessionId={comments.sessionId} comment={comment} />
              ))}
              {writing && anchor && (
                <CommentEditor
                  onCancel={() => comments.setWriting(null)}
                  onSave={(text) => {
                    setComments(comments.sessionId, (all) => [...all, newComment({ path: comments.path, ...anchor, quote: line.text, text })]);
                    comments.setWriting(null);
                  }}
                />
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function Empty({ children }: { readonly children: React.ReactNode }) {
  return <p className="px-5 py-8 text-center text-[13px] text-ink3">{children}</p>;
}
