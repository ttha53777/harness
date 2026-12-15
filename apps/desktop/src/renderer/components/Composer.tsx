import type { AgentView, SessionView } from "@harness/daemon";
import type { RuntimeMode } from "@harness/protocol";
import { ArrowUp, Square } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { daemon } from "../lib/daemon.ts";
import { agentReady, attempt, rememberProject, useStore } from "../lib/store.ts";
import { sendMessage, startSession, stopSession } from "./actions.ts";
import { MentionMenu, RepoChip, useRepoMention } from "./RepoPicker.tsx";
import { cx, Hint, Picker, type MenuOption } from "./ui.tsx";

export const MODE_OPTIONS: ReadonlyArray<MenuOption<RuntimeMode>> = [
  { value: "ask", label: "Ask first", detail: "Asks before edits and commands" },
  { value: "auto-edit", label: "Auto-edit", detail: "Edits files freely, asks before commands" },
  { value: "full-auto", label: "Full auto", detail: "Never asks. The worktree is not a sandbox" },
];

const drafts = new Map<string, string>();

function useAutosize(ref: React.RefObject<HTMLTextAreaElement | null>, value: string, max = 320) {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.style.height = "0px";
    element.style.height = `${Math.min(max, element.scrollHeight)}px`;
  }, [ref, value, max]);
}

function modelOptions(agent: AgentView | undefined): ReadonlyArray<MenuOption<string>> {
  return (agent?.capabilities?.models ?? []).map((model) => ({ value: model.id, label: model.label, ...(model.description ? { detail: model.description } : {}) }));
}

function defaultModel(agent: AgentView | undefined): string | undefined {
  const models = agent?.capabilities?.models ?? [];
  return (models.find((model) => model.isDefault) ?? models[0])?.id;
}

function Shell({ children, focused }: { readonly children: React.ReactNode; readonly focused: boolean }) {
  return (
    <div
      className={cx(
        "relative rounded-pop border bg-raised transition-[border-color,box-shadow] duration-[120ms]",
        focused ? "border-ink3/60 shadow-[0_0_0_3px_color-mix(in_srgb,var(--ink)_6%,transparent)]" : "border-line-strong",
      )}
    >
      {children}
    </div>
  );
}

function SendButton({ mode, disabled, onClick }: { readonly mode: "send" | "stop"; readonly disabled?: boolean; readonly onClick: () => void }) {
  return (
    <Hint label={mode === "stop" ? "Stop (Esc)" : "Send (↵)"}>
      <button
        onClick={onClick}
        disabled={disabled}
        aria-label={mode === "stop" ? "Stop" : "Send"}
        className="flex size-7 items-center justify-center rounded-full bg-ink text-bg transition-opacity hover:opacity-85 disabled:opacity-25"
      >
        {mode === "stop" ? <Square size={11} fill="currentColor" /> : <ArrowUp size={15} strokeWidth={2.25} />}
      </button>
    </Hint>
  );
}

/** The composer under a session's transcript. While the agent works, messages join the running turn. */
export function SessionComposer({ session }: { readonly session: SessionView }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(drafts.get(session.id) ?? "");
  const [focused, setFocused] = useState(false);
  const [sending, setSending] = useState(false);
  const agent = useStore((s) => s.agents.find((candidate) => candidate.id === session.provider));
  useAutosize(ref, text);

  useEffect(() => {
    setText(drafts.get(session.id) ?? "");
    ref.current?.focus();
  }, [session.id]);

  const working = session.status === "working" || session.status === "needs-you";
  const closed = session.status === "landed";
  const model = modelOptions(agent).find((option) => option.value === session.model)?.label ?? session.model ?? defaultModel(agent);

  const submit = async () => {
    const value = text.trim();
    if (!value || sending) return;
    setSending(true);
    const ok = await sendMessage(session.id, value);
    setSending(false);
    if (ok) {
      setText("");
      drafts.delete(session.id);
    }
  };

  if (closed) {
    return (
      <div className="mx-auto w-full max-w-[720px] px-8 pb-5">
        <p className="rounded-pop border border-line px-4 py-3 text-center text-[13px] text-ink3">
          {session.outcome === "merged" ? `Landed on ${session.baseBranch}.` : "Discarded."} Start a new session to keep going.
        </p>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-[720px] px-8 pb-5">
      <Shell focused={focused}>
        <textarea
          ref={ref}
          value={text}
          rows={1}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(event) => {
            setText(event.target.value);
            drafts.set(session.id, event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit();
            }
          }}
          placeholder={working ? "Add to what the agent is doing…" : "Reply…"}
          className="selectable block max-h-80 min-h-[44px] w-full resize-none bg-transparent px-4 pb-1 pt-3 text-[14px] leading-[1.55] outline-none placeholder:text-ink3"
        />
        <div className="flex items-center gap-1 px-2.5 pb-2">
          <span className="px-1.5 text-[12px] font-medium text-ink3">
            {agent?.label ?? session.provider}
            {model ? ` · ${model}` : ""}
          </span>
          <Picker
            label="Permission mode"
            value={session.mode}
            options={MODE_OPTIONS}
            onChange={(mode) => void attempt(daemon.request("sessions.setMode", { sessionId: session.id, mode }))}
          />
          <span className="flex-1" />
          {working && !text.trim() ? (
            <SendButton mode="stop" onClick={() => stopSession(session.id)} />
          ) : (
            <SendButton mode="send" disabled={!text.trim() || sending} onClick={() => void submit()} />
          )}
        </div>
      </Shell>
    </div>
  );
}

/** The composer that starts a session: project, agent, model and mode, then a prompt. */
export function NewSessionComposer({ projectId: initialProject }: { readonly projectId?: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const projects = useStore((s) => s.projects);
  const agents = useStore((s) => s.agents);
  const defaultAgent = useStore((s) => s.defaultAgent);
  const defaultMode = useStore((s) => s.defaultMode);
  const lastProject = useStore((s) => s.lastProject);
  const [projectId, setProjectId] = useState(
    initialProject ?? (lastProject && projects.some((project) => project.id === lastProject) ? lastProject : projects[0]?.id) ?? "",
  );
  const [agentId, setAgentId] = useState(
    defaultAgent && agents.some((agent) => agent.id === defaultAgent) ? defaultAgent : (agents.find(agentReady)?.id ?? agents[0]?.id ?? ""),
  );
  const agent = agents.find((candidate) => candidate.id === agentId);
  const [model, setModel] = useState<string | undefined>(undefined);
  const [mode, setMode] = useState<RuntimeMode>(defaultMode);
  const [text, setText] = useState(drafts.get(`new:${initialProject ?? ""}`) ?? "");
  const [focused, setFocused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [caret, setCaret] = useState(0);
  const mention = useRepoMention({ text, caret, projects });
  useAutosize(ref, text, 420);

  const pickRepo = (id: string) => {
    setProjectId(id);
    rememberProject(id);
  };
  const pickMention = (id: string) => {
    pickRepo(id);
    const next = mention.remove();
    setText(next.text);
    drafts.set(`new:${initialProject ?? ""}`, next.text);
    setCaret(next.caret);
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(next.caret, next.caret);
    });
  };

  useEffect(() => {
    if (initialProject) setProjectId(initialProject);
    ref.current?.focus();
  }, [initialProject]);
  useEffect(() => {
    if (!projects.some((project) => project.id === projectId) && projects[0]) setProjectId(projects[0].id);
  }, [projectId, projects]);
  useEffect(() => setModel(undefined), [agentId]);

  const ready = agentReady(agent);
  const chosenModel = model ?? defaultModel(agent);
  const canStart = ready && Boolean(projectId) && text.trim().length > 0 && !busy;

  const start = async () => {
    if (!canStart || !agent) return;
    setBusy(true);
    const ok = await startSession({ projectId, provider: agent.id, mode, prompt: text.trim(), ...(chosenModel ? { model: chosenModel } : {}) });
    setBusy(false);
    if (ok) {
      drafts.delete(`new:${initialProject ?? ""}`);
      setText("");
    }
  };

  return (
    <Shell focused={focused}>
      <div className="flex items-center gap-2 px-3 pt-3">
        <RepoChip projectId={projectId} onChange={pickRepo} />
      </div>
      <textarea
        ref={ref}
        value={text}
        rows={4}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={(event) => {
          setText(event.target.value);
          setCaret(event.target.selectionStart);
          drafts.set(`new:${initialProject ?? ""}`, event.target.value);
        }}
        onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
        onKeyDown={(event) => {
          const picked = mention.onKeyDown(event);
          if (picked === "handled") return;
          if (picked) {
            pickMention(picked.id);
            return;
          }
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            void start();
          }
        }}
        placeholder="Describe the task. Type @ to pick another repository."
        className="selectable block min-h-[96px] w-full resize-none bg-transparent px-4 pb-2 pt-2.5 text-[14px] leading-[1.6] outline-none placeholder:text-ink3"
      />
      <MentionMenu matches={mention.matches} active={mention.active} onHover={mention.setIndex} onPick={(project) => pickMention(project.id)} />
      <div className="flex items-center gap-0.5 px-2.5 pb-2.5">
        <Picker
          label="Agent"
          value={agentId}
          options={agents.map((candidate) => ({
            value: candidate.id,
            label: candidate.label,
            ...(agentReady(candidate) ? {} : { detail: candidate.status.install.kind === "installed" ? "Not signed in" : "Not installed" }),
          }))}
          onChange={setAgentId}
        />
        {chosenModel && modelOptions(agent).length > 0 && (
          <Picker label="Model" value={chosenModel} options={modelOptions(agent)} onChange={setModel} />
        )}
        <Picker label="Permission mode" value={mode} options={MODE_OPTIONS} onChange={setMode} />
        <span className="flex-1" />
        {busy && <span className="shimmer mr-2 text-[12px]">Creating worktree</span>}
        <SendButton mode="send" disabled={!canStart} onClick={() => void start()} />
      </div>
    </Shell>
  );
}
