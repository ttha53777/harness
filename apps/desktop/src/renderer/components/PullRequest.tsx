import type { GitHubStatus, SessionView } from "@harness/daemon";
import { GitPullRequest } from "lucide-react";
import { useEffect, useState } from "react";

import { daemon } from "../lib/daemon.ts";
import { openPullRequest, pushPullRequest } from "./actions.ts";
import { Button, cx, Dialog, Hint } from "./ui.tsx";

export const PR_STATE: Record<NonNullable<SessionView["pr"]>["state"], string> = {
  open: "Open",
  draft: "Draft",
  merged: "Merged",
  closed: "Closed",
};

/** A pull request's number and state; opens it on GitHub. */
export function PrChip({ session, className }: { readonly session: SessionView; readonly className?: string }) {
  const pr = session.pr;
  if (!pr) return null;
  return (
    <Hint label={`Open #${pr.number} on GitHub`}>
      <button
        onClick={() => void window.harness.openExternal(pr.url)}
        className={cx(
          "no-drag inline-flex h-6 shrink-0 items-center gap-1.5 rounded-ctl border border-line bg-sunk px-1.5 text-[12px] font-medium text-ink2 hover:text-ink",
          className,
        )}
      >
        <GitPullRequest size={12} strokeWidth={2} className="text-ink3" />#{pr.number}
        <span className="font-normal text-ink3">{PR_STATE[pr.state]}</span>
      </button>
    </Hint>
  );
}

function statusProblem(status: GitHubStatus | undefined): string | undefined {
  if (!status) return undefined;
  switch (status.kind) {
    case "missing":
      return "Harness opens pull requests with the GitHub CLI, which isn't installed. Install it (brew install gh), sign in with gh auth login, then try again.";
    case "signed-out":
      return "The GitHub CLI isn't signed in. Run gh auth login in a terminal, then try again. Harness never sees your GitHub credentials.";
    case "no-remote":
      return "This repository isn't on GitHub, so there's nowhere to open a pull request.";
    default:
      return undefined;
  }
}

/**
 * Commits the session's changes to its branch as you, pushes the branch, and
 * opens a pull request with your GitHub CLI. The session stays open, so the
 * agent can address review.
 */
export function PullRequestDialog({
  open,
  onOpenChange,
  session,
  title: initialTitle,
  body: initialBody,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly session: SessionView;
  readonly title: string;
  readonly body: string;
}) {
  const [title, setTitle] = useState(initialTitle);
  const [body, setBody] = useState(initialBody);
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<GitHubStatus | undefined>();

  useEffect(() => {
    if (!open) return;
    setTitle(initialTitle);
    setBody(initialBody);
    setStatus(undefined);
    let cancelled = false;
    void daemon.request("github.status", { projectId: session.projectId }).then(
      (result) => !cancelled && setStatus(result),
      () => !cancelled && setStatus({ kind: "missing" }),
    );
    return () => {
      cancelled = true;
    };
  }, [open, initialTitle, initialBody, session.projectId]);

  const problem = statusProblem(status);
  const ready = status?.kind === "ready";
  const submit = async () => {
    if (!ready || !title.trim() || busy) return;
    setBusy(true);
    const ok = await openPullRequest(session.id, { title: title.trim(), body, draft });
    setBusy(false);
    if (ok) onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Open a pull request"
      description={
        <>
          Commits the changes to <span className="font-mono text-[12px]">{session.branch}</span> as you, pushes it, and opens a pull request into{" "}
          <span className="font-mono text-[12px]">{session.baseBranch}</span>
          {status?.kind === "ready" && status.account ? ` as ${status.account}` : ""}.
        </>
      }
      width={560}
    >
      {problem ? (
        <p className="mb-3 rounded-ctl border border-line-strong bg-sunk px-3 py-2 text-[12.5px] leading-[1.5]">{problem}</p>
      ) : !status ? (
        <p className="shimmer mb-3 text-[12.5px]">Checking the GitHub CLI</p>
      ) : null}
      <label className="text-[12px] font-medium text-ink2" htmlFor="pr-title">
        Title
      </label>
      <input
        id="pr-title"
        autoFocus
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        className="selectable mt-1.5 h-8 w-full rounded-ctl border border-line-strong bg-bg px-3 text-[13px] outline-none focus:border-ink3"
      />
      <label className="mt-3 block text-[12px] font-medium text-ink2" htmlFor="pr-body">
        Description
      </label>
      <textarea
        id="pr-body"
        value={body}
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void submit();
        }}
        rows={8}
        className="selectable mt-1.5 w-full resize-none rounded-ctl border border-line-strong bg-bg px-3 py-2 text-[13px] leading-[1.55] outline-none focus:border-ink3"
      />
      <div className="mt-4 flex items-center gap-2">
        <label className="flex flex-1 cursor-default items-center gap-2 text-[13px] text-ink2">
          <input type="checkbox" checked={draft} onChange={(event) => setDraft(event.target.checked)} className="accent-[var(--ink)]" />
          Open as a draft
        </label>
        <Button variant="ghost" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button variant="primary" disabled={!ready || !title.trim() || busy} onClick={() => void submit()}>
          {busy ? "Pushing…" : "Open pull request"} <span className="text-bg/60">⌘↵</span>
        </Button>
      </div>
    </Dialog>
  );
}

/** Commits and pushes what changed since the pull request was opened or last pushed. */
export function PushDialog({
  open,
  onOpenChange,
  session,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly session: SessionView;
}) {
  const [message, setMessage] = useState("Address review");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setMessage("Address review");
  }, [open]);
  const submit = async () => {
    if (!message.trim() || busy) return;
    setBusy(true);
    const ok = await pushPullRequest(session.id, message.trim());
    setBusy(false);
    if (ok) onOpenChange(false);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Push to #${session.pr?.number ?? ""}`}
      description="Commits what changed since the last push, as you, and pushes it to the pull request."
      width={480}
    >
      <label className="text-[12px] font-medium text-ink2" htmlFor="push-message">
        Commit message
      </label>
      <input
        id="push-message"
        autoFocus
        value={message}
        onChange={(event) => setMessage(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") void submit();
        }}
        className="selectable mt-1.5 h-8 w-full rounded-ctl border border-line-strong bg-bg px-3 font-mono text-[12.5px] outline-none focus:border-ink3"
      />
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="ghost" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button variant="primary" disabled={!message.trim() || busy} onClick={() => void submit()}>
          {busy ? "Pushing…" : "Push"}
        </Button>
      </div>
    </Dialog>
  );
}

/** The pull request's description to start from: what the agent said it did, then the task. */
export function pullRequestBody(summary: string | undefined, prompt: string | undefined): string {
  const parts = [summary?.trim(), prompt?.trim() ? `Task:\n\n${prompt.trim().split("\n").map((line) => `> ${line}`).join("\n")}` : undefined];
  return parts.filter(Boolean).join("\n\n");
}
