import { readFileSync } from "node:fs";
import { join } from "node:path";

import { checkEventStream } from "@harness/agent-host";
import type { AgentEvent, TurnItem } from "@harness/protocol";
import { describe, expect, it } from "vitest";

import { ClaudeEventMapper, type SDKMessage } from "../src/index.ts";

interface Fixture {
  readonly header: { prompt: string; turnId: string; cwd: string };
  readonly messages: SDKMessage[];
}

function load(name: string): Fixture {
  const [header, ...lines] = readFileSync(join(import.meta.dirname, "fixtures", `${name}.jsonl`), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  // Permission and Stop markers drive live replays; the mapper sees only SDK messages.
  return { header, messages: lines.filter((line: Record<string, unknown>) => !("harness" in line)) };
}

/** Replays recorded SDK messages through the mapper as the session would. */
function replay(fixture: Fixture, options: { declineBash?: boolean } = {}): AgentEvent[] {
  const { turnId, prompt, cwd } = fixture.header;
  const mapper = new ClaudeEventMapper(cwd);
  mapper.beginTurn(turnId);
  const events: AgentEvent[] = [
    { type: "turn.started", turnId },
    { type: "item.updated", item: { id: `${turnId}:prompt`, turnId, kind: "user-message", status: "completed", text: prompt } },
  ];
  for (const message of fixture.messages) {
    if (options.declineBash && message.type === "assistant") {
      for (const block of (message.message.content ?? []) as unknown as Array<Record<string, unknown>>) {
        if (block.type === "tool_use" && block.name === "Bash") mapper.markDeclined(block.id as string);
      }
    }
    events.push(...mapper.map(message));
  }
  return events;
}

function finalItems(events: AgentEvent[]): TurnItem[] {
  const items = new Map<string, TurnItem>();
  for (const event of events) if (event.type === "item.updated") items.set(event.item.id, event.item);
  return [...items.values()];
}

describe("Claude replay: list-files", () => {
  const events = replay(load("list-files"));

  it("conforms", () => {
    expect(checkEventStream(events)).toEqual([]);
  });

  it("produces a completed ls command with its output, then an answer", () => {
    const items = finalItems(events);
    const command = items.find((item) => item.kind === "command");
    expect(command).toMatchObject({ status: "completed" });
    expect(command?.kind === "command" && command.command).toMatch(/\bls\b/);
    expect(command?.kind === "command" && command.output).toContain("notes.md");
    const answer = items.filter((item) => item.kind === "agent-message").at(-1);
    expect(answer?.kind === "agent-message" && answer.text.length).toBeGreaterThan(0);
  });

  it("streams text as live deltas whose sum matches the saved text", () => {
    const items = finalItems(events);
    for (const item of items) {
      if (item.kind !== "agent-message" && item.kind !== "reasoning") continue;
      const streamed = events
        .filter((e): e is Extract<AgentEvent, { type: "output.delta" }> => e.type === "output.delta" && e.itemId === item.id)
        .map((e) => e.chunk)
        .join("");
      if (streamed.length > 0) expect(streamed).toBe(item.text);
    }
    expect(events.some((e) => e.type === "output.delta")).toBe(true);
  });

  it("ends the turn as completed with usage", () => {
    expect(events.at(-1)).toMatchObject({ type: "turn.ended", status: "completed", reusable: true });
    expect(events.some((e) => e.type === "usage.updated")).toBe(true);
  });
});

describe("Claude replay: write-approval", () => {
  const events = replay(load("write-approval"));

  it("conforms and completes the approved command", () => {
    expect(checkEventStream(events)).toEqual([]);
    const command = finalItems(events).find((item) => item.kind === "command");
    expect(command).toMatchObject({ status: "completed" });
    expect(command?.kind === "command" && command.command).toContain("hello.txt");
  });
});

describe("Claude replay: write-declined", () => {
  const events = replay(load("write-declined"), { declineBash: true });

  it("conforms and marks the command declined, not failed", () => {
    expect(checkEventStream(events)).toEqual([]);
    const command = finalItems(events).find((item) => item.kind === "command");
    expect(command).toMatchObject({ status: "declined" });
    expect(events.at(-1)).toMatchObject({ type: "turn.ended", status: "completed" });
  });
});
