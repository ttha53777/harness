/**
 * Replays a recorded Codex session (test/fixtures/*.jsonl) as an app-server.
 * Frames Codex sent are sent again in order; at each frame Harness sent, the
 * replay waits until the live client sends the same request (by method) or
 * the same response (by id), so the adapter is driven exactly as recorded.
 * REPLAY_FIXTURE names the fixture file.
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

type Message = Record<string, unknown>;
const [, ...lines] = readFileSync(process.env.REPLAY_FIXTURE!, "utf8").trim().split("\n");
const frames = lines.map((line) => JSON.parse(line) as { dir: "in" | "out"; msg: Message });

const liveIds = new Map<unknown, unknown>(); // recorded client request id -> live id
const inbox: Message[] = [];
let wake: (() => void) | undefined;

const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line) as Message;
  if (message.method === "initialize") {
    send({ id: message.id, result: { userAgent: "replay", codexHome: "/home/user/.codex", platformFamily: "unix", platformOs: "macos" } });
    return;
  }
  if (message.method === "initialized") return;
  inbox.push(message);
  wake?.();
});

async function next(match: (message: Message) => boolean): Promise<Message> {
  for (;;) {
    const index = inbox.findIndex(match);
    if (index >= 0) return inbox.splice(index, 1)[0]!;
    await new Promise<void>((resolve) => (wake = resolve));
  }
}

for (const { dir, msg } of frames) {
  if (dir === "out") {
    if (typeof msg.method === "string") {
      const live = await next((m) => m.method === msg.method && m.id !== undefined);
      liveIds.set(msg.id, live.id);
    } else {
      await next((m) => m.method === undefined && m.id === msg.id);
    }
    continue;
  }
  const isResponse = msg.method === undefined && msg.id !== undefined;
  send(isResponse ? { ...msg, id: liveIds.get(msg.id) ?? msg.id } : msg);
}

// Answer anything after the recording ends, then wait to be stopped.
for (;;) {
  const message = await next(() => true);
  if (message.id !== undefined && message.method !== undefined) send({ id: message.id, result: {} });
}
