/**
 * Records a real Claude Code session as a replay fixture.
 *
 *   corepack pnpm tsx scripts/record-claude.ts <name> "<prompt>" [--decline | --interrupt]
 *
 * Runs in a fresh temporary folder with no settings files loaded, approves
 * every request (or declines it with --decline, or presses Stop with
 * --interrupt as soon as a command runs or a request is asked), and writes
 * the raw SDK messages, scrubbed of local paths and personal configuration,
 * to packages/provider-claude/test/fixtures/<name>.jsonl. Permission prompts
 * and the Stop are saved as `{"harness": ...}` markers in order with the
 * messages, so replays can drive a session exactly as recorded.
 * Uses the signed-in Claude Code account on this machine.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";

import { checkEventStream } from "@harness/agent-host";
import { ClaudeProvider } from "@harness/provider-claude";
import type { AgentEvent } from "@harness/protocol";
import type { SDKMessage } from "@harness/provider-claude";

const [name, prompt] = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
if (!name || !prompt) {
  console.error('Usage: tsx scripts/record-claude.ts <name> "<prompt>" [--decline]');
  process.exit(2);
}

const workspace = await realpath(await mkdtemp(join(tmpdir(), "harness-rec-")));
await writeFile(join(workspace, "notes.md"), "# Notes\n\nShip the webhook retries.\n");
await writeFile(join(workspace, "app.ts"), 'export const greeting = "hello";\n');

type Marker = { harness: "permission"; toolName: string; input: Record<string, unknown>; toolUseID: string } | { harness: "interrupt" };
const raw: Array<SDKMessage | Marker> = [];
const provider = new ClaudeProvider({
  settingSources: [],
  onSdkMessage: (m) => raw.push(m),
  onPermission: (call) => raw.push({ harness: "permission", ...call }),
});
const status = await provider.status();
if (status.install.kind !== "installed" || status.auth?.kind !== "signed-in") {
  console.error("Claude Code must be installed and signed in:", status.install.kind, status.auth?.kind);
  process.exit(1);
}

const session = await provider.open({
  sessionId: randomUUID(),
  cwd: workspace,
  policy: { mode: "ask", interaction: "default" },
  model: "haiku",
});
const events: AgentEvent[] = [];
const turnId = randomUUID();
const timeout = setTimeout(() => {
  console.error("Timed out.");
  void session.interrupt();
}, 180_000);

const decline = process.argv.includes("--decline");
const interrupt = process.argv.includes("--interrupt");
let stopped = false;
const events$ = session.events[Symbol.asyncIterator]();
await session.startTurn({ turnId, text: prompt });
for (;;) {
  const next = await events$.next();
  if (next.done) break;
  const event = next.value;
  events.push(event);
  const running =
    (event.type === "item.updated" && event.item.kind === "command" && event.item.status === "in-progress") ||
    (event.type === "request.updated" && event.request.status === "pending");
  if (interrupt && running && !stopped) {
    stopped = true;
    console.log("  stopping");
    raw.push({ harness: "interrupt" });
    await session.interrupt();
  }
  if (!interrupt && event.type === "request.updated" && event.request.status === "pending") {
    console.log(`  ${decline ? "declining" : "approving"}: ${event.request.kind === "approval" ? event.request.title : "questions"}`);
    await session.respond(
      event.request.id,
      event.request.kind === "approval"
        ? decline
          ? { decision: "decline", note: "Not that one." }
          : { decision: "accept" }
        : { answers: Object.fromEntries(event.request.questions.map((q) => [q.id, [q.options[0]?.label ?? ""]])) },
    );
  }
  if (event.type === "item.updated" && event.item.status !== "in-progress") {
    console.log(`  ${event.item.kind} ${event.item.status}`);
  }
  if (event.type === "turn.ended") {
    console.log(`  turn ${event.status}${event.failure ? `: ${event.failure.message}` : ""}`);
    break;
  }
}
clearTimeout(timeout);
await session.close();
for (let next = await events$.next(); !next.done; next = await events$.next()) events.push(next.value);

// Scrub local paths, the account name and personal configuration.
const home = homedir();
const user = userInfo().username;
const scrub = (text: string) =>
  text.split(workspace).join("/workspace").split(home).join("/home/user").split(user).join("user");
const keepInit = ["type", "subtype", "session_id", "uuid", "model", "cwd", "permissionMode", "claude_code_version", "tools", "apiKeySource"];
/** Drops the user's MCP connectors, plugins, skills and plan usage, which live in their account, not in the fixture. */
function scrubMessage(record: Record<string, unknown>): Record<string, unknown> {
  if (record.type === "system" && record.subtype === "init") {
    const kept = Object.fromEntries(Object.entries(record).filter(([key]) => keepInit.includes(key)));
    if (Array.isArray(kept.tools)) kept.tools = kept.tools.filter((tool) => !String(tool).startsWith("mcp__"));
    return kept;
  }
  if (record.type === "system" && record.subtype === "commands_changed" && Array.isArray(record.commands)) {
    return { ...record, commands: record.commands.filter((c) => (c as Record<string, unknown>).builtin === true) };
  }
  // Streamed tool input arrives in arbitrary chunks that can split a path, so
  // scrubbing can't see it. Harness reads tool input from complete messages only.
  if (record.type === "stream_event") {
    const event = record.event as { type?: string; delta?: { type?: string } } | undefined;
    if (event?.type === "content_block_delta" && event.delta?.type === "input_json_delta") {
      return { ...record, event: { ...event, delta: { ...event.delta, partial_json: "" } } };
    }
  }
  if (record.type === "rate_limit_event") {
    const info = (record.rate_limit_info ?? {}) as Record<string, unknown>;
    return { ...record, rate_limit_info: { status: info.status, resetsAt: info.resetsAt, rateLimitType: info.rateLimitType } };
  }
  return record;
}
const lines = raw.map((message) => scrub(JSON.stringify(scrubMessage(message as Record<string, unknown>))));
const out = join(import.meta.dirname, "..", "packages/provider-claude/test/fixtures", `${name}.jsonl`);
await writeFile(out, `${JSON.stringify({ prompt: scrub(prompt), turnId, cwd: "/workspace" })}\n${lines.join("\n")}\n`);
await rm(workspace, { recursive: true, force: true });

const violations = checkEventStream(events);
console.log(`\nRecorded ${raw.length} SDK messages, ${events.length} Harness events -> ${out}`);
console.log(violations.length === 0 ? "Conformance: ok" : `Conformance violations:\n  ${violations.join("\n  ")}`);
process.exit(violations.length === 0 ? 0 : 1);
