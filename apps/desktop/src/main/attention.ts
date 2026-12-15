import type { AgentView, ClientMessage, DaemonEvent, ServerMessage, SessionView } from "@harness/daemon";
import { app, BrowserWindow, MessageChannelMain, Notification, type MessagePortMain, type UtilityProcess } from "electron";

type Status = SessionView["status"];

/**
 * Keeps the user posted when they're elsewhere: a notification when a session
 * needs them, is ready, finished or failed, and a dock badge counting the
 * sessions waiting on them. It listens to the daemon on its own channel, so it
 * works with every window closed.
 */
export class Attention {
  readonly #statuses = new Map<string, Status>();
  readonly #agents = new Map<string, string>();
  #port: MessagePortMain | undefined;
  #seeded = false;

  constructor(private readonly options: { readonly show: (sessionId: string) => void }) {}

  /** Listens to a (new) daemon process. */
  connect(daemon: UtilityProcess): void {
    this.#port?.close();
    const { port1, port2 } = new MessageChannelMain();
    daemon.postMessage({ type: "connect" }, [port1]);
    this.#port = port2;
    this.#seeded = false;
    port2.on("message", ({ data }) => this.#receive(data as ServerMessage));
    port2.start();
    const request: ClientMessage = { id: 1, method: "app.state", params: {} };
    port2.postMessage(request);
  }

  #receive(message: ServerMessage): void {
    if ("result" in message && message.id === 1) {
      const state = message.result as { sessions: SessionView[]; agents: AgentView[] };
      for (const agent of state.agents) this.#agents.set(agent.id, agent.label);
      for (const session of state.sessions) this.#statuses.set(session.id, session.status);
      this.#seeded = true;
      this.#badge();
      return;
    }
    if (!("event" in message)) return;
    const event: DaemonEvent = message.event;
    if (event.type === "agents") for (const agent of event.agents) this.#agents.set(agent.id, agent.label);
    if (event.type !== "session" || !this.#seeded) return;
    const session = event.session;
    const before = this.#statuses.get(session.id);
    this.#statuses.set(session.id, session.status);
    if (before === session.status) return;
    this.#badge();
    const wasBusy = before === "working" || before === "needs-you";
    if (session.status === "needs-you") this.#notify(session, `${this.#agent(session)} is waiting for you.`, true);
    else if (wasBusy && session.status === "ready") this.#notify(session, readyText(session));
    else if (wasBusy && session.status === "failed") this.#notify(session, `Stopped: ${session.lastFailure?.message ?? "something went wrong."}`);
    else if (before === "working" && session.status === "idle") this.#notify(session, "Finished, with no changes to review.");
  }

  #agent(session: SessionView): string {
    return this.#agents.get(session.provider) ?? session.provider;
  }

  #notify(session: SessionView, body: string, urgent = false): void {
    if (BrowserWindow.getFocusedWindow()) return;
    if (urgent) app.dock?.bounce("informational");
    if (!Notification.isSupported()) return;
    const notification = new Notification({ title: session.title, body: body.length > 180 ? `${body.slice(0, 179)}…` : body, silent: !urgent });
    notification.on("click", () => this.options.show(session.id));
    notification.show();
  }

  #badge(): void {
    const waiting = [...this.#statuses.values()].filter((status) => status === "needs-you").length;
    app.dock?.setBadge(waiting > 0 ? String(waiting) : "");
  }
}

function readyText(session: SessionView): string {
  const diff = session.diff;
  if (!diff || diff.files === 0) return "Ready to review.";
  return `Ready to review: ${diff.files} ${diff.files === 1 ? "file" : "files"}, +${diff.added} −${diff.removed}.`;
}
