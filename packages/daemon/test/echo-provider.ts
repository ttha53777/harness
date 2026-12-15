import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { AsyncQueue } from "@harness/agent-host";
import type { AgentEvent, AgentProvider, AgentStatus, AgentSession, RequestAnswer, SessionOptions, UserTurn } from "@harness/protocol";

/** A provider that answers every turn with one message, and remembers how it was opened. */
export class EchoProvider implements AgentProvider {
  constructor(
    readonly id = "echo",
    readonly label = "Echo",
    readonly instructionsFile?: string,
  ) {}
  readonly opened: SessionOptions[] = [];
  readonly auth = {
    status: async () => ({ kind: "signed-in" as const, method: "none" }),
    login: async () => {
      throw new Error("no");
    },
    logout: async () => ({ kind: "signed-out" as const, methods: [] }),
  };
  async status(): Promise<AgentStatus> {
    return { install: { kind: "installed" as const, path: "/bin/echo", version: "1.0.0" } };
  }
  async capabilities() {
    return { resume: true, steer: false, rollback: false, fork: false, plan: false, images: false, modes: [], models: [] };
  }
  async open(options: SessionOptions): Promise<AgentSession> {
    this.opened.push(options);
    return new EchoSession(options.resume?.nativeId ?? `native-${this.opened.length}`, options.cwd);
  }
}

export class EchoSession implements AgentSession {
  readonly events = new AsyncQueue<AgentEvent>();
  #hold: ((answer: RequestAnswer) => void) | undefined;
  constructor(
    readonly nativeId: string,
    private readonly cwd: string,
  ) {
    this.events.push({ type: "session.updated", status: "ready", nativeId });
  }
  /** Notes Harness sent along with turns, oldest first. */
  static readonly notes: string[] = [];
  async startTurn(turn: UserTurn): Promise<void> {
    if (turn.note) EchoSession.notes.push(turn.note);
    this.events.push({ type: "turn.started", turnId: turn.turnId });
    this.events.push({ type: "item.updated", item: { id: `${turn.turnId}:p`, turnId: turn.turnId, kind: "user-message", status: "completed", text: turn.text } });
    if (turn.text === "hold") {
      this.events.push({
        type: "request.updated",
        request: { id: "r1", kind: "approval", turnId: turn.turnId, status: "pending", subject: "command", title: "Run", options: ["accept", "decline"] },
      });
      this.events.push({ type: "item.updated", item: { id: `${turn.turnId}:c`, turnId: turn.turnId, kind: "command", status: "in-progress", command: "make", output: "" } });
      return; // Never ends: simulates the app quitting mid-turn.
    }
    await writeFile(join(this.cwd, "echo.txt"), turn.text);
    this.events.push({ type: "output.delta", itemId: `${turn.turnId}:a`, chunk: "ok" });
    this.events.push({ type: "item.updated", item: { id: `${turn.turnId}:a`, turnId: turn.turnId, kind: "agent-message", status: "completed", text: `echo ${turn.text}` } });
    this.events.push({ type: "turn.ended", turnId: turn.turnId, status: "completed", reusable: true });
  }
  async interrupt(): Promise<void> {}
  async respond(_id: string, answer: RequestAnswer): Promise<void> {
    this.#hold?.(answer);
  }
  async close(): Promise<void> {
    this.events.push({ type: "session.updated", status: "stopped" });
    this.events.end();
  }
}

