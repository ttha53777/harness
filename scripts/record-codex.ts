/**
 * Records a real Codex session as JSON-RPC frames, for replay tests.
 *
 *   corepack pnpm exec tsx scripts/record-codex.ts <name> "<prompt>" [--decline | --interrupt] [--codex <path>]
 *
 * Runs in a throwaway git repository with Harness's "ask" policy. Approvals
 * are accepted, declined with --decline, or the turn is stopped with
 * --interrupt as soon as a command runs or an approval is asked. Frames are
 * scrubbed: only the methods the adapter reads are kept, and paths, the home
 * folder and the username are replaced.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { agentEnvironment, loginShellPath } from "@harness/agent-host";
import { git } from "@harness/daemon";
import type { AgentEvent } from "@harness/protocol";
import { CodexProvider, CodexSession, startAppServer } from "@harness/provider-codex";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { decline: { type: "boolean" }, interrupt: { type: "boolean" }, codex: { type: "string" } },
});
const [name, prompt] = positionals;
if (!name || !prompt) throw new Error('Usage: record-codex.ts <name> "<prompt>" [--decline | --interrupt]');

const workspace = await realpath(await mkdtemp(join(tmpdir(), "harness-rec-")));
await writeFile(join(workspace, "notes.md"), "# Notes\n\nShip the webhook retries.\n");
await writeFile(join(workspace, "app.ts"), 'export const greeting = "hello";\n');
await git(workspace, ["init", "-q", "-b", "main"]);
await git(workspace, ["add", "."]);
await git(workspace, ["-c", "user.name=Harness", "-c", "user.email=harness@localhost", "commit", "-q", "-m", "init"]);

const install = await new CodexProvider(values.codex ? { binaryPath: values.codex } : {}).install();
if (install.kind !== "installed") throw new Error("Codex is not installed.");
const frames: Array<{ dir: "in" | "out"; msg: Record<string, unknown> }> = [];
const session = await CodexSession.open(
  { sessionId: "rec", cwd: workspace, policy: { mode: "ask", interaction: "default" } },
  {
    binaryPath: install.path,
    env: agentEnvironment(process.env, { path: await loginShellPath(), configured: {} }),
    startServer: async (options) => {
      const server = await startAppServer(options);
      server.rpc.tap((dir, msg) => frames.push({ dir, msg: msg as Record<string, unknown> }));
      return server;
    },
  },
);

const turnId = "turn-1";
const events: AgentEvent[] = [];
let stopped = false;
await session.startTurn({ turnId, text: prompt });
for await (const event of session.events) {
  events.push(event);
  if (event.type === "request.updated" && event.request.status === "pending" && !values.interrupt) {
    await session.respond(
      event.request.id,
      event.request.kind === "approval"
        ? values.decline
          ? { decision: "decline", note: "Not that one." }
          : { decision: "accept" }
        : { answers: Object.fromEntries(event.request.questions.map((q) => [q.id, q.options[0] ? [q.options[0].label] : []])) },
    );
  }
  const running =
    (event.type === "item.updated" && event.item.kind === "command" && event.item.status === "in-progress") ||
    (event.type === "request.updated" && event.request.status === "pending");
  if (values.interrupt && running && !stopped) {
    stopped = true;
    await session.interrupt();
  }
  if (event.type === "turn.ended") void session.close();
}

// --- Scrub ------------------------------------------------------------------

const KEEP_NOTIFICATIONS = new Set([
  "turn/started",
  "turn/completed",
  "item/started",
  "item/completed",
  "item/agentMessage/delta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
  "item/commandExecution/outputDelta",
  "turn/plan/updated",
  "thread/tokenUsage/updated",
  "error",
  "serverRequest/resolved",
]);
const requestMethods = new Map<unknown, string>();
const kept: unknown[] = [];
for (const { dir, msg } of frames) {
  const hasId = msg.id !== undefined;
  const method = typeof msg.method === "string" ? msg.method : undefined;
  if (dir === "out") {
    if (method) requestMethods.set(msg.id, method);
    if (method === "initialized") continue;
    // Client requests are matched by method only; their params aren't replayed.
    kept.push({ dir, msg: method ? { id: msg.id, method } : msg });
    continue;
  }
  if (method && hasId) kept.push({ dir, msg }); // A request from Codex.
  else if (method) {
    if (KEEP_NOTIFICATIONS.has(method)) kept.push({ dir, msg });
  } else {
    const forMethod = requestMethods.get(msg.id);
    const result = (msg.result ?? {}) as Record<string, unknown>;
    if (forMethod === "thread/start") {
      kept.push({ dir, msg: { id: msg.id, result: { thread: { id: (result.thread as { id: string }).id }, model: result.model } } });
    } else if (forMethod === "turn/start") {
      kept.push({ dir, msg: { id: msg.id, result: { turn: result.turn } } });
    } else {
      kept.push({ dir, msg: "error" in msg ? { id: msg.id, error: msg.error } : { id: msg.id, result: {} } });
    }
  }
}

const home = homedir();
const user = userInfo().username;
const scrub = (text: string) =>
  text.split(workspace).join("/workspace").split(home).join("/home/user").split(user).join("user");
const header = { prompt, turnId, decision: values.interrupt ? "interrupt" : values.decline ? "decline" : "accept" };
const out = join(import.meta.dirname, "..", "packages", "provider-codex", "test", "fixtures", `${name}.jsonl`);
await mkdir(join(out, ".."), { recursive: true });
await writeFile(out, `${scrub(JSON.stringify(header))}\n${kept.map((frame) => scrub(JSON.stringify(frame))).join("\n")}\n`);
await rm(workspace, { recursive: true, force: true });

const ended = events.find((event) => event.type === "turn.ended");
console.log(`Saved ${kept.length} of ${frames.length} frames to ${out}`);
console.log(`Turn ended: ${ended?.type === "turn.ended" ? ended.status : "never"}`);
for (const event of events) {
  if (event.type === "item.updated" && event.item.status !== "in-progress") console.log(`  ${event.item.kind} ${event.item.status} ${event.item.id}`);
  if (event.type === "request.updated") console.log(`  request ${event.request.kind} ${event.request.status}`);
}
