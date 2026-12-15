import type { RuntimeMode } from "@harness/protocol";

import { daemon } from "../lib/daemon.ts";
import { attempt, select, setDefaults, toast, useStore } from "../lib/store.ts";

export async function openRepository(): Promise<void> {
  const path = await window.harness.openDirectory();
  if (!path) return;
  const project = await attempt(daemon.request("projects.add", { path }));
  if (project) select({ kind: "new", projectId: project.id });
}

export async function startSession(input: {
  readonly projectId: string;
  readonly provider: string;
  readonly model?: string;
  readonly mode: RuntimeMode;
  readonly prompt: string;
}): Promise<boolean> {
  setDefaults({ mode: input.mode, agent: input.provider });
  const session = await attempt(
    daemon.request("sessions.create", {
      projectId: input.projectId,
      provider: input.provider,
      mode: input.mode,
      prompt: input.prompt,
      ...(input.model ? { model: input.model } : {}),
    }),
  );
  if (!session) return false;
  useStore.setState((s) => ({ sessions: { ...s.sessions, [session.id]: session } }));
  select({ kind: "session", id: session.id });
  return true;
}

/** Sends a message: a new turn when the agent is idle, or added to the running turn. */
export async function sendMessage(sessionId: string, text: string): Promise<boolean> {
  const session = useStore.getState().sessions[sessionId];
  const running = session?.status === "working" || session?.status === "needs-you";
  const result = await attempt(daemon.request(running ? "sessions.steer" : "sessions.send", { sessionId, text }));
  return result !== undefined;
}

export function stopSession(sessionId: string): void {
  void attempt(daemon.request("sessions.interrupt", { sessionId }));
}

export async function landSession(sessionId: string, message: string): Promise<boolean> {
  const session = await attempt(daemon.request("sessions.land", { sessionId, message }));
  if (!session) return false;
  toast(`Landed on ${session.baseBranch ?? "the base branch"}.`);
  return true;
}

export async function discardSession(sessionId: string): Promise<boolean> {
  const session = await attempt(daemon.request("sessions.discard", { sessionId }));
  if (!session) return false;
  toast("Discarded. The worktree and its branch are gone.");
  return true;
}
