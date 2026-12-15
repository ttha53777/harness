/**
 * Phase 0 exit test, headless: check sign-in, run a turn with each signed-in
 * agent in its own worktree, restart (new store and manager on the same
 * database), and resume each session by its native id to show the agent
 * still remembers the first turn.
 *
 *   corepack pnpm exec tsx scripts/exit-test.ts [options]
 *
 *   --agents claude,codex   Which agents to run (default: both).
 *   --login <agent>         Sign in first, through the agent's own login.
 *   --method <id>           Sign-in method for --login (default: the first offered).
 *   --codex <path>          Use this codex binary, such as the pinned dev one.
 *   --keep                  Keep the temporary repository and state.
 *
 * Runs in a throwaway git repository. Approvals are accepted automatically.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { checkEventStream } from "@harness/agent-host";
import { git, SessionManager, Store } from "@harness/daemon";
import type { AgentEvent, AgentProvider, AuthState, RuntimePolicy } from "@harness/protocol";
import { ClaudeProvider } from "@harness/provider-claude";
import { CodexProvider } from "@harness/provider-codex";

const { values } = parseArgs({
  options: {
    agents: { type: "string", default: "claude,codex" },
    login: { type: "string" },
    method: { type: "string" },
    codex: { type: "string" },
    keep: { type: "boolean", default: false },
  },
});

const all: Record<string, { provider: AgentProvider; model?: string }> = {
  claude: { provider: new ClaudeProvider({ settingSources: [] }), model: "haiku" },
  codex: { provider: new CodexProvider(values.codex ? { binaryPath: values.codex } : {}) },
};
const wanted = values.agents.split(",").map((name) => name.trim());
const log = (line = "") => process.stdout.write(`${line}\n`);
const failures: string[] = [];

// --- 1. Install and sign-in --------------------------------------------------

if (values.login) {
  const entry = all[values.login];
  if (!entry) throw new Error(`Unknown agent ${values.login}.`);
  const status = await entry.provider.status();
  if (status.auth?.kind !== "signed-out") {
    log(`${entry.provider.label}: ${status.auth ? `already ${status.auth.kind}` : status.install.kind}.`);
  } else {
    const method = values.method ?? status.auth.methods[0]?.id;
    if (!method) throw new Error(`${entry.provider.label} offers no sign-in method here.`);
    const flow = await entry.provider.auth.login(method);
    let done: AuthState;
    if (flow.kind === "terminal") {
      // The agent's own login, in this terminal: what the user types goes to it, not to Harness.
      log(`Signing in to ${entry.provider.label} in its own login:`);
      await new Promise<void>((resolve, reject) => {
        const child = spawn(flow.command.file, [...flow.command.args], {
          env: flow.command.env,
          ...(flow.command.cwd ? { cwd: flow.command.cwd } : {}),
          stdio: "inherit",
        });
        child.once("error", reject);
        child.once("exit", () => resolve());
      });
      done = await entry.provider.auth.status();
    } else {
      const [url, code] = await Promise.all([flow.url, flow.userCode]);
      log(`Sign in to ${entry.provider.label} in your browser:\n  ${url ?? "(the agent opened it)"}`);
      if (code) log(`Enter this code there: ${code}`);
      done = await flow.done;
    }
    log(`${entry.provider.label}: ${done.kind}${done.kind === "signed-in" && done.account ? ` as ${done.account}` : ""}.`);
  }
}

const ready: string[] = [];
for (const name of wanted) {
  const entry = all[name];
  if (!entry) throw new Error(`Unknown agent ${name}.`);
  const status = await entry.provider.status();
  const install =
    status.install.kind === "installed"
      ? `${status.install.version} at ${status.install.path}`
      : status.install.kind === "not-installed"
        ? `not installed. ${status.install.installHint}`
        : status.install.detail;
  const auth = status.auth
    ? status.auth.kind === "signed-in"
      ? `signed in (${status.auth.method}${status.auth.plan ? `, ${status.auth.plan}` : ""})`
      : status.auth.kind === "signed-out"
        ? `signed out; run with --login ${name}`
        : `sign-in unknown: ${status.auth.detail}`
    : "";
  log(`${entry.provider.label}: ${install}${auth ? `; ${auth}` : ""}`);
  if (status.auth?.kind === "signed-in") ready.push(name);
}
if (ready.length === 0) {
  log("\nNo agent is ready to run.");
  process.exit(1);
}

// --- 2. First run -------------------------------------------------------------

const work = await mkdtemp(join(tmpdir(), "harness-exit-"));
const repo = join(work, "repo");
await git(work, ["init", "-q", "-b", "main", repo]);
await writeFile(join(repo, "README.md"), "# Exit test\n");
await git(repo, ["add", "."]);
await git(repo, ["-c", "user.name=Harness", "-c", "user.email=harness@localhost", "commit", "-q", "-m", "init"]);
const database = join(work, "state.db");
const worktreeRoot = join(work, "worktrees");
const providers = ready.map((name) => all[name]!.provider);
const policy: RuntimePolicy = { mode: "auto-edit", interaction: "default" };
const word = (name: string) => `${name}-${Math.random().toString(36).slice(2, 7)}`;

function attach(manager: SessionManager): Map<string, AgentEvent[]> {
  const events = new Map<string, AgentEvent[]>();
  manager.subscribe(({ sessionId, event }) => {
    events.set(sessionId, [...(events.get(sessionId) ?? []), event]);
    if (event.type === "request.updated" && event.request.status === "pending") {
      const answer =
        event.request.kind === "approval"
          ? { decision: "accept" as const }
          : { answers: Object.fromEntries(event.request.questions.map((q) => [q.id, q.options[0] ? [q.options[0].label] : []])) };
      void manager.respond(sessionId, event.request.id, answer);
    }
  });
  return events;
}

async function turn(manager: SessionManager, events: Map<string, AgentEvent[]>, sessionId: string, text: string) {
  const started = Date.now();
  const turnId = await manager.sendTurn(sessionId, text);
  const result = await manager.waitForTurn(turnId);
  const turnEvents = (events.get(sessionId) ?? []).filter((event) => !("turnId" in event) || event.turnId === turnId || event.type !== "turn.started");
  const violations = checkEventStream(turnEvents.filter((event) => event.type !== "session.updated"));
  const reply = manager.store
    .items(sessionId, turnId)
    .filter((item) => item.kind === "agent-message")
    .map((item) => (item as { text: string }).text)
    .join("\n")
    .trim();
  const failure = manager.store.turns(sessionId).find((t) => t.id === turnId)?.failure;
  return { ...result, reply, violations, failure, seconds: ((Date.now() - started) / 1000).toFixed(1) };
}

const secrets = new Map<string, { sessionId: string; secret: string }>();
{
  log("\nFirst run");
  const store = new Store(database);
  const manager = new SessionManager({ store, providers, worktreeRoot });
  const events = attach(manager);
  const project = await manager.addProject(repo);
  await Promise.all(
    ready.map(async (name) => {
      const secret = word(name);
      const session = await manager.createSession({
        projectId: project.id,
        provider: all[name]!.provider.id,
        title: `${name} exit test`,
        policy,
        ...(all[name]!.model ? { model: all[name]!.model } : {}),
      });
      secrets.set(name, { sessionId: session.id, secret });
      const result = await turn(
        manager,
        events,
        session.id,
        `Create a file named secret.txt containing exactly "${secret}". Then reply with one short sentence.`,
      );
      const file = await readFile(join(session.worktreePath!, "secret.txt"), "utf8").catch(() => "(missing)");
      const row = store.session(session.id)!;
      log(`  ${name}: turn ${result.status} in ${result.seconds}s; native id ${row.nativeId}; worktree ${row.branch}`);
      if (result.failure) log(`    failure: ${result.failure.kind}: ${result.failure.message}`);
      log(`    secret.txt: ${file.trim()}`);
      if (result.status !== "completed") failures.push(`${name}: first turn ${result.status}`);
      if (file.trim() !== secret) failures.push(`${name}: secret.txt was not written in the worktree`);
      if (result.violations.length > 0) failures.push(`${name}: ${result.violations.join("; ")}`);
    }),
  );
  await manager.stopAll();
  store.close();
}

// --- 3. Restart and resume ---------------------------------------------------

{
  log("\nAfter restart");
  const store = new Store(database);
  const manager = new SessionManager({ store, providers, worktreeRoot });
  const events = attach(manager);
  await Promise.all(
    [...secrets].map(async ([name, { sessionId, secret }]) => {
      const nativeBefore = store.session(sessionId)!.nativeId;
      const result = await turn(
        manager,
        events,
        sessionId,
        "Without reading any files or running any commands: what exact text did you put in secret.txt earlier in this conversation? Reply with only that text.",
      );
      const nativeAfter = store.session(sessionId)!.nativeId;
      log(`  ${name}: turn ${result.status} in ${result.seconds}s; reply "${result.reply}"`);
      if (result.failure) log(`    failure: ${result.failure.kind}: ${result.failure.message}`);
      if (nativeAfter !== nativeBefore) failures.push(`${name}: resumed under a different native id`);
      if (!result.reply.includes(secret)) failures.push(`${name}: did not remember the first turn after resuming`);
      if (result.violations.length > 0) failures.push(`${name}: ${result.violations.join("; ")}`);
      log(`    ${store.turns(sessionId).length} turns saved; same native id: ${nativeAfter === nativeBefore}`);
    }),
  );
  await manager.stopAll();
  store.close();
}

if (!values.keep) await rm(work, { recursive: true, force: true });
else log(`\nKept ${work}`);
log(failures.length === 0 ? "\nPASS" : `\nFAIL\n  ${failures.join("\n  ")}`);
process.exit(failures.length === 0 ? 0 : 1);
