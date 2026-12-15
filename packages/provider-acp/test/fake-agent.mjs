// A small ACP agent for tests: speaks JSON-RPC 2.0 over stdio, and acts on
// keywords in the prompt. Records every method it receives to $FAKE_ACP_LOG.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const log = process.env.FAKE_ACP_LOG;
const authStatus = process.env.FAKE_ACP_AUTH; // "authenticated" | "unauthenticated" | undefined
let nextId = 1000;
const waiting = new Map();
let cwd = process.cwd();
let cancel;

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    send({ id, method, params });
  });

process.stdout.write("this line is not protocol\n");

createInterface({ input: process.stdin }).on("line", async (line) => {
  const message = JSON.parse(line);
  if (log) appendFileSync(log, `${JSON.stringify({ method: message.method, params: message.params, result: message.result })}\n`);
  if (message.method === undefined) {
    waiting.get(message.id)?.(message.result);
    waiting.delete(message.id);
    return;
  }
  const reply = (result) => send({ id: message.id, result });
  const fail = (code, text) => send({ id: message.id, error: { code, message: text } });
  const p = message.params ?? {};
  switch (message.method) {
    case "initialize":
      return reply({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, ...(authStatus ? { auth: { status: {} } } : {}) },
        authMethods: [{ id: "oauth", name: "Sign in" }],
      });
    case "auth/status":
      return reply({ state: authStatus, accounts: [{ label: "someone@example.com", active: true }] });
    case "session/new":
      cwd = p.cwd;
      return reply({
        sessionId: "s-1",
        modes: {
          currentModeId: "default",
          availableModes: [
            { id: "default", name: "Default" },
            { id: "autoEdit", name: "Auto edit" },
            { id: "yolo", name: "YOLO" },
          ],
        },
        configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] }],
      });
    case "session/load":
      cwd = p.cwd;
      update(p.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old prompt" } });
      update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old answer" } });
      return reply({ modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } });
    case "session/set_mode":
    case "session/set_config_option":
      return reply({});
    case "session/cancel":
      cancel?.();
      return;
    case "session/prompt": {
      const sid = p.sessionId;
      const text = p.prompt.map((block) => block.text ?? "").join("");
      if (text.includes("auth")) return fail(-32000, "Authentication required");
      if (text.includes("hang")) {
        update(sid, { sessionUpdate: "tool_call", toolCallId: "t-hang", title: "Thinking hard", kind: "think", status: "in_progress" });
        await new Promise((resolve) => (cancel = resolve));
        return reply({ stopReason: "cancelled" });
      }
      if (text.includes("ask")) {
        update(sid, { sessionUpdate: "tool_call", toolCallId: "t-1", title: "make test", kind: "execute", status: "pending", rawInput: { command: "make test" } });
        const answer = await ask("session/request_permission", {
          sessionId: sid,
          toolCall: { toolCallId: "t-1" },
          options: [
            { optionId: "yes", name: "Allow", kind: "allow_once" },
            { optionId: "always", name: "Always allow", kind: "allow_always" },
            { optionId: "no", name: "Reject", kind: "reject_once" },
          ],
        });
        if (answer.outcome.outcome === "cancelled") return reply({ stopReason: "cancelled" });
        if (answer.outcome.optionId === "no") {
          update(sid, { sessionUpdate: "tool_call_update", toolCallId: "t-1", status: "failed" });
          update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Skipped." } });
          return reply({ stopReason: "end_turn" });
        }
        update(sid, {
          sessionUpdate: "tool_call_update",
          toolCallId: "t-1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: `ran with ${answer.outcome.optionId}` } }],
          rawOutput: { exitCode: 0 },
        });
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Tests pass." } });
        return reply({ stopReason: "end_turn" });
      }
      if (text.includes("edit")) {
        const path = join(cwd, "notes.txt");
        writeFileSync(path, "new\n");
        update(sid, { sessionUpdate: "tool_call", toolCallId: "t-2", title: "Write notes.txt", kind: "edit", status: "in_progress", locations: [{ path }] });
        update(sid, { sessionUpdate: "tool_call_update", toolCallId: "t-2", status: "completed", content: [{ type: "diff", path, oldText: null, newText: "new\n" }] });
        return reply({ stopReason: "end_turn" });
      }
      update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Considering." } });
      update(sid, { sessionUpdate: "plan", entries: [{ content: "Say hello", priority: "high", status: "in_progress" }] });
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } });
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } });
      update(sid, { sessionUpdate: "usage_update", used: 1200, size: 200000, cost: { amount: 0.01, currency: "USD" } });
      return reply({ stopReason: text.includes("refuse") ? "refusal" : "end_turn" });
    }
    default:
      return fail(-32601, `Method not found: ${message.method}`);
  }
});
