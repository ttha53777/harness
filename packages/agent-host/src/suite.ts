import type { AgentEvent, AgentRequest, AgentSession, RequestAnswer } from "@harness/protocol";

import { checkEventStream } from "./conformance.ts";

/**
 * The scenarios every adapter must pass, on recorded or scripted sessions.
 * Each adapter supplies a session that plays the scenario; the suite drives
 * it the same way for every agent and judges the events by the same rules.
 */
export const SCENARIOS = {
  "approve-command": "The agent asks to run a command; the user accepts; the command runs and the turn completes.",
  "decline-command": "The agent asks to run a command; the user declines with a note; the command shows as declined and the turn still completes.",
  question: "The agent asks a multiple-choice question; the user picks the first option; the turn completes.",
  interrupt: "A command is running; the user presses Stop; the turn ends as interrupted.",
  "process-exit": "The agent's process dies mid-turn; the turn fails as process-exit, not reusable, and the session ends in error.",
} as const;

export type ScenarioName = keyof typeof SCENARIOS;

export interface ScenarioRun {
  readonly events: AgentEvent[];
  /** Everything wrong with the run; empty when the adapter passed. */
  readonly problems: string[];
}

const SCENARIO_TIMEOUT_MS = 10_000;

function answerFor(scenario: ScenarioName, request: AgentRequest): RequestAnswer | undefined {
  if (request.kind === "question") {
    return { answers: Object.fromEntries(request.questions.map((q) => [q.id, q.options[0] ? [q.options[0].label] : []])) };
  }
  if (scenario === "approve-command") return { decision: "accept" };
  if (scenario === "decline-command") return { decision: "decline", note: "Not that one." };
  return undefined;
}

export async function runScenario(scenario: ScenarioName, session: AgentSession): Promise<ScenarioRun> {
  const events: AgentEvent[] = [];
  const problems: string[] = [];
  let stopped = false;

  const drive = (async () => {
    await session.startTurn({ turnId: "turn-1", text: SCENARIOS[scenario] });
    for await (const event of session.events) {
      events.push(event);
      if (event.type === "request.updated" && event.request.status === "pending") {
        const answer = answerFor(scenario, event.request);
        if (answer) await session.respond(event.request.id, answer);
      }
      const commandRunning = event.type === "item.updated" && event.item.kind === "command" && event.item.status === "in-progress";
      const asked = event.type === "request.updated" && event.request.status === "pending";
      if (scenario === "interrupt" && !stopped && (commandRunning || asked)) {
        stopped = true;
        await session.interrupt();
      }
      if (event.type === "turn.ended" && scenario !== "process-exit") void session.close();
    }
  })();

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), SCENARIO_TIMEOUT_MS)));
  const outcome = await Promise.race([drive.then(() => "done" as const), timeout]).catch((error: unknown) => {
    problems.push(`threw: ${error instanceof Error ? error.message : String(error)}`);
    return "error" as const;
  });
  clearTimeout(timer);
  if (outcome === "timeout") {
    problems.push(`did not finish within ${SCENARIO_TIMEOUT_MS} ms`);
    await session.close().catch(() => undefined);
  }

  problems.push(...checkEventStream(events).map((violation) => `conformance: ${violation}`));
  problems.push(...judge(scenario, events));
  return { events, problems };
}

function judge(scenario: ScenarioName, events: AgentEvent[]): string[] {
  const problems: string[] = [];
  const ended = events.filter((e): e is Extract<AgentEvent, { type: "turn.ended" }> => e.type === "turn.ended");
  const end = ended.at(-1);
  const requests = new Map<string, AgentRequest>();
  for (const event of events) if (event.type === "request.updated") requests.set(event.request.id, event.request);
  const finalItems = new Map<string, Extract<AgentEvent, { type: "item.updated" }>["item"]>();
  for (const event of events) if (event.type === "item.updated") finalItems.set(event.item.id, event.item);
  const commands = [...finalItems.values()].filter((item) => item.kind === "command");

  if (ended.length !== 1) problems.push(`expected one turn.ended, got ${ended.length}`);
  if (!events.some((e) => e.type === "item.updated" && e.item.kind === "user-message")) {
    problems.push("the user's prompt was not recorded as an item");
  }
  const expectStatus = (status: string) => {
    if (end?.status !== status) problems.push(`turn ended ${end?.status ?? "never"}, expected ${status}`);
  };
  const approvals = [...requests.values()].filter((r) => r.kind === "approval");

  switch (scenario) {
    case "approve-command":
      expectStatus("completed");
      if (!approvals.some((r) => r.subject === "command" && r.status === "resolved" && r.decision === "accept")) {
        problems.push("no command approval resolved as accept");
      }
      if (!commands.some((item) => item.status === "completed")) problems.push("no command completed");
      if (!events.some((e) => e.type === "item.updated" && e.item.kind === "agent-message" && e.item.status === "completed")) {
        problems.push("no completed agent message");
      }
      break;
    case "decline-command":
      expectStatus("completed");
      if (!approvals.some((r) => r.subject === "command" && r.status === "resolved" && r.decision === "decline")) {
        problems.push("no command approval resolved as decline");
      }
      if (!commands.some((item) => item.status === "declined")) problems.push("the declined command is not marked declined");
      break;
    case "question": {
      expectStatus("completed");
      const question = [...requests.values()].find((r) => r.kind === "question");
      if (!question) problems.push("no question was asked");
      else if (question.status !== "resolved" || !("answers" in question) || !question.answers) {
        problems.push("the question was not resolved with the answers");
      }
      break;
    }
    case "interrupt":
      expectStatus("interrupted");
      if ([...requests.values()].some((r) => r.status === "pending")) problems.push("a request was left pending");
      if (commands.some((item) => item.status === "in-progress")) problems.push("a command was left in progress");
      break;
    case "process-exit":
      expectStatus("failed");
      if (end?.failure?.kind !== "process-exit") problems.push(`failure kind ${end?.failure?.kind ?? "none"}, expected process-exit`);
      if (end?.reusable !== false) problems.push("a dead process was reported as reusable");
      if (events.at(-1)?.type !== "session.updated" || (events.at(-1) as { status?: string }).status !== "error") {
        problems.push("the session did not end in error");
      }
      break;
  }
  return problems;
}
