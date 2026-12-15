import type { Attempt } from "@harness/daemon";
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
  readonly contextFrom?: ReadonlyArray<string>;
}): Promise<boolean> {
  setDefaults({ mode: input.mode, agent: input.provider });
  const session = await attempt(
    daemon.request("sessions.create", {
      projectId: input.projectId,
      provider: input.provider,
      mode: input.mode,
      prompt: input.prompt,
      ...(input.model ? { model: input.model } : {}),
      ...(input.contextFrom?.length ? { contextFrom: [...input.contextFrom] } : {}),
    }),
  );
  if (!session) return false;
  useStore.setState((s) => ({ sessions: { ...s.sessions, [session.id]: session } }));
  select({ kind: "session", id: session.id });
  return true;
}

/** Starts one task on several agents, each on a branch of its own, and opens them side by side. */
export async function startGroup(input: {
  readonly projectId: string;
  readonly attempts: ReadonlyArray<Attempt>;
  readonly mode: RuntimeMode;
  readonly prompt: string;
  readonly contextFrom?: ReadonlyArray<string>;
}): Promise<boolean> {
  setDefaults({ mode: input.mode });
  const sessions = await attempt(
    daemon.request("sessions.createGroup", {
      projectId: input.projectId,
      attempts: input.attempts.map((a) => ({ provider: a.provider, ...(a.model ? { model: a.model } : {}) })),
      mode: input.mode,
      prompt: input.prompt,
      ...(input.contextFrom?.length ? { contextFrom: [...input.contextFrom] } : {}),
    }),
  );
  if (!sessions?.[0]?.groupId) return false;
  useStore.setState((s) => ({ sessions: { ...s.sessions, ...Object.fromEntries(sessions.map((session) => [session.id, session])) } }));
  select({ kind: "group", id: sessions[0].groupId });
  return true;
}

/**
 * Sends a message: a new turn when the agent is idle, or added to the running
 * turn. Context from other sessions needs a turn of its own.
 */
export async function sendMessage(sessionId: string, text: string, contextFrom?: ReadonlyArray<string>): Promise<boolean> {
  const session = useStore.getState().sessions[sessionId];
  const running = session?.status === "working" || session?.status === "needs-you";
  if (running && contextFrom?.length) {
    toast("Attached sessions go with the next message. Wait for the agent to finish, or stop it.", "error");
    return false;
  }
  const result = await attempt(
    running
      ? daemon.request("sessions.steer", { sessionId, text })
      : daemon.request("sessions.send", { sessionId, text, ...(contextFrom?.length ? { contextFrom: [...contextFrom] } : {}) }),
  );
  return result !== undefined;
}

export async function openPullRequest(sessionId: string, input: { title: string; body: string; draft: boolean }): Promise<boolean> {
  const session = await attempt(daemon.request("sessions.openPr", { sessionId, ...input }));
  if (!session?.pr) return false;
  toast(`Opened pull request #${session.pr.number}.`);
  return true;
}

export async function pushPullRequest(sessionId: string, message: string): Promise<boolean> {
  const session = await attempt(daemon.request("sessions.pushPr", { sessionId, message }));
  if (!session?.pr) return false;
  toast(`Pushed to pull request #${session.pr.number}.`);
  return true;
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
