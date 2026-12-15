import type { InstructionsView } from "@harness/daemon";
import { Check } from "lucide-react";
import { useEffect, useState } from "react";

import { daemon } from "../lib/daemon.ts";
import { attempt, toast, useStore } from "../lib/store.ts";
import { Button, cx, Dialog } from "./ui.tsx";

/**
 * A repository's agent instructions, in one place. AGENTS.md holds them, and
 * each agent's own file (CLAUDE.md, GEMINI.md, …) imports it, so every agent
 * reads the same text however it looks for it.
 */
export function InstructionsDialog({ projectId, onClose }: { readonly projectId: string; readonly onClose: () => void }) {
  const project = useStore((s) => s.projects.find((candidate) => candidate.id === projectId));
  const [view, setView] = useState<InstructionsView | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [text, setText] = useState("");
  const [commit, setCommit] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void daemon.request("instructions.read", { projectId }).then(
      (result) => {
        if (cancelled) return;
        setView(result);
        setText(result.proposed);
      },
      (failure: Error) => !cancelled && setError(failure.message),
    );
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const shared = view?.files[0];
  const pointers = view?.files.slice(1).filter((file) => view.agents.some((agent) => agent.file === file.name)) ?? [];
  const changed = view ? text.trim() !== view.proposed.trim() || view.state !== "shared" : false;
  const dirty = changed || (commit && (view?.uncommitted.length ?? 0) > 0);

  const save = async () => {
    if (!view || busy) return;
    setBusy(true);
    const next = await attempt(daemon.request("instructions.save", { projectId, content: text, commit: commit && Boolean(view.branch) }));
    setBusy(false);
    if (!next) return;
    toast(commit && view.branch ? `Saved and committed to ${view.branch}.` : "Saved. Commit the files for new sessions to read them.");
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Agent instructions"
      description={`What every agent reads before it starts work in ${project?.name ?? "this repository"}.`}
      width={640}
    >
      {error ? (
        <p className="text-[13px] text-ink2">{error}</p>
      ) : !view ? (
        <p className="shimmer text-[13px]">Reading the repository</p>
      ) : (
        <>
          <div className="mb-3 divide-y divide-line rounded-ctl border border-line">
            {view.agents.map((agent) => {
              const file = view.files.find((candidate) => candidate.name === agent.file);
              const followsShared = agent.file === "AGENTS.md" || Boolean(file?.imports);
              return (
                <div key={agent.id} className="flex h-8 items-center gap-2.5 px-3 text-[12.5px]">
                  <span className="w-[130px] shrink-0 truncate font-medium">{agent.label}</span>
                  <span className="font-mono text-[12px] text-ink2">{agent.file}</span>
                  <span className="flex-1" />
                  <span className={cx("flex items-center gap-1.5", followsShared && file?.exists ? "text-ink2" : "text-ink3")}>
                    {followsShared && file?.exists ? (
                      <>
                        <Check size={13} strokeWidth={2.25} />
                        {agent.file === "AGENTS.md" ? "Reads the shared file" : "Follows AGENTS.md"}
                      </>
                    ) : file?.exists ? (
                      "Its own instructions"
                    ) : (
                      "No file yet"
                    )}
                  </span>
                </div>
              );
            })}
          </div>

          {view.state === "partial" && (
            <p className="mb-3 rounded-ctl border border-line-strong bg-sunk px-3 py-2 text-[12.5px] leading-[1.5]">
              {pointers.some((file) => file.exists && !file.imports)
                ? "The agents read different files today. Saving brings their text together in AGENTS.md and points "
                : "Saving writes AGENTS.md and points "}
              {pointers.map((file) => file.name).join(" and ")} at it, so every agent follows the same instructions.
            </p>
          )}

          <div className="flex items-baseline justify-between">
            <label className="text-[12px] font-medium text-ink2" htmlFor="instructions">
              AGENTS.md
            </label>
            {shared && !shared.exists && <span className="text-[11.5px] text-ink3">New file</span>}
          </div>
          <textarea
            id="instructions"
            autoFocus
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void save();
            }}
            rows={11}
            placeholder={"How to build and test this project, conventions to follow, things to avoid.\n\nFor example:\n- Use pnpm, not npm.\n- Run pnpm check before finishing."}
            spellCheck={false}
            className="selectable mt-1.5 w-full resize-none rounded-ctl border border-line-strong bg-bg px-3 py-2 font-mono text-[12.5px] leading-[1.55] outline-none placeholder:text-ink3 focus:border-ink3"
          />

          <div className="mt-4 flex items-center gap-2">
            {view.branch ? (
              <label className="flex flex-1 cursor-default items-center gap-2 text-[13px] text-ink2">
                <input type="checkbox" checked={commit} onChange={(event) => setCommit(event.target.checked)} className="accent-[var(--ink)]" />
                Commit to <span className="font-mono text-[12px]">{view.branch}</span>
                <span className="text-[12px] text-ink3">· new sessions start from it</span>
              </label>
            ) : (
              <span className="flex-1 text-[12px] text-ink3">The checkout isn't on a branch, so the files are saved but not committed.</span>
            )}
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" disabled={!dirty || busy} onClick={() => void save()}>
              {busy ? "Saving…" : "Save"} <span className="text-bg/60">⌘↵</span>
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
