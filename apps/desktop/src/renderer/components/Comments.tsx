import type { SessionView } from "@harness/daemon";
import { MessageSquare, Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { setComments, useStore, type ReviewComment } from "../lib/store.ts";
import { sendMessage } from "./actions.ts";
import type { DiffLine } from "./diff.ts";
import { Button, Kbd } from "./ui.tsx";

const NONE: ReviewComment[] = [];

export function useComments(sessionId: string): ReviewComment[] {
  return useStore((s) => s.comments[sessionId] ?? NONE);
}

/** Where a diff line sits, for anchoring a comment to it. */
export function lineAnchor(line: DiffLine): { readonly line: number; readonly side: "new" | "old" } | null {
  if (line.type === "del" && line.oldNo !== undefined) return { line: line.oldNo, side: "old" };
  if (line.newNo !== undefined) return { line: line.newNo, side: "new" };
  return null;
}

/** The message the agent gets: each comment with its file, line and the line's text. */
export function commentMessage(comments: ReadonlyArray<ReviewComment>): string {
  const sorted = [...comments].sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  const body = sorted
    .map((comment, index) => {
      const where = `${comment.path}:${comment.line}${comment.side === "old" ? " (a line you removed)" : ""}`;
      const quote = comment.quote.trim() ? `\n   > ${comment.quote.trim().slice(0, 200)}` : "";
      return `${index + 1}. ${where}${quote}\n   ${comment.text.replace(/\n/g, "\n   ")}`;
    })
    .join("\n\n");
  return `I reviewed your changes and left ${comments.length === 1 ? "a comment" : `${comments.length} comments`}. Please address ${comments.length === 1 ? "it" : "each one"}:\n\n${body}`;
}

/** The "+" that appears in a diff line's gutter on hover. */
export function AddCommentButton({ onClick }: { readonly onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      aria-label="Comment on this line"
      className="absolute left-0.5 top-[2px] flex size-[17px] items-center justify-center rounded-[4px] bg-ink text-bg opacity-0 transition-opacity focus-visible:opacity-100 group-hover/line:opacity-100"
    >
      <Plus size={12} strokeWidth={2.5} />
    </button>
  );
}

/** Writing a new comment, or changing one. */
export function CommentEditor({
  initial = "",
  onSave,
  onCancel,
}: {
  readonly initial?: string;
  readonly onSave: (text: string) => void;
  readonly onCancel: () => void;
}) {
  const [text, setText] = useState(initial);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  const save = () => (text.trim() ? onSave(text.trim()) : onCancel());
  return (
    <div className="mx-3 my-1.5 rounded-ctl border border-line-strong bg-raised p-2 font-sans shadow-sm">
      <textarea
        ref={field}
        value={text}
        rows={2}
        placeholder="What should the agent change here?"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || !event.shiftKey)) {
            event.preventDefault();
            save();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onCancel();
          }
        }}
        className="block w-full resize-none bg-transparent text-[13px] leading-[1.5] text-ink outline-none placeholder:text-ink3"
      />
      <div className="mt-1.5 flex items-center justify-end gap-1.5">
        <span className="mr-auto text-[11.5px] text-ink3">
          <Kbd>↵</Kbd> to save · <Kbd>⇧↵</Kbd> new line
        </span>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" disabled={!text.trim()} onClick={save}>
          Comment
        </Button>
      </div>
    </div>
  );
}

/** A saved comment under its line. Click to change it. */
export function CommentNote({ sessionId, comment }: { readonly sessionId: string; readonly comment: ReviewComment }) {
  const [editing, setEditing] = useState(false);
  if (editing)
    return (
      <CommentEditor
        initial={comment.text}
        onCancel={() => setEditing(false)}
        onSave={(text) => {
          setComments(sessionId, (all) => all.map((c) => (c.id === comment.id ? { ...c, text } : c)));
          setEditing(false);
        }}
      />
    );
  return (
    <div className="group/note mx-3 my-1.5 flex items-start gap-2 rounded-ctl border border-line bg-raised px-2.5 py-1.5 font-sans">
      <MessageSquare size={13} className="mt-[3px] shrink-0 text-ink3" />
      <button onClick={() => setEditing(true)} className="min-w-0 flex-1 whitespace-pre-wrap text-left text-[13px] leading-[1.5] text-ink">
        {comment.text}
      </button>
      <button
        aria-label="Delete comment"
        onClick={() => setComments(sessionId, (all) => all.filter((c) => c.id !== comment.id))}
        className="flex size-5 shrink-0 items-center justify-center rounded-[4px] text-ink3 opacity-0 hover:bg-hover hover:text-ink group-hover/note:opacity-100"
      >
        <X size={12} />
      </button>
    </div>
  );
}

/** Sends every pending comment to the agent as one message. */
export function CommentsBar({ session }: { readonly session: SessionView }) {
  const comments = useComments(session.id);
  const [sending, setSending] = useState(false);
  if (comments.length === 0 || session.outcome) return null;
  const working = session.status === "working" || session.status === "needs-you";
  const send = async () => {
    setSending(true);
    const sent = await sendMessage(session.id, commentMessage(comments));
    setSending(false);
    if (sent) {
      const ids = new Set(comments.map((c) => c.id));
      setComments(session.id, (all) => all.filter((c) => !ids.has(c.id)));
    }
  };
  return (
    <div className="flex shrink-0 items-center gap-2 border-t border-line bg-side px-3 py-2">
      <MessageSquare size={14} className="text-ink2" />
      <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink2">
        {comments.length} {comments.length === 1 ? "comment" : "comments"} not sent yet
      </span>
      <Button size="sm" variant="ghost" onClick={() => setComments(session.id, () => [])}>
        Clear
      </Button>
      <Button size="sm" variant="primary" disabled={sending} onClick={() => void send()}>
        {working ? "Send to the agent now" : comments.length === 1 ? "Send comment" : `Send ${comments.length} comments`}
      </Button>
    </div>
  );
}

export function newComment(fields: Omit<ReviewComment, "id">): ReviewComment {
  return { id: crypto.randomUUID(), ...fields };
}
