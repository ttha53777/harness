import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ClaudeAuth, claudeMode, parseAuthStatus } from "../src/index.ts";

const methods = [{ id: "console", label: "Anthropic Console (API billing)" }];

describe("parseAuthStatus", () => {
  it("reads a signed-in status", () => {
    const stdout = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "a@example.com", subscriptionType: "pro" });
    expect(parseAuthStatus(stdout, methods)).toEqual({ kind: "signed-in", method: "claude.ai", account: "a@example.com", plan: "pro" });
  });

  it("reads a signed-out status and offers the given methods", () => {
    expect(parseAuthStatus(JSON.stringify({ loggedIn: false }), methods)).toEqual({ kind: "signed-out", methods });
  });

  it("reports unreadable output as unknown", () => {
    expect(parseAuthStatus("not json", methods).kind).toBe("unknown");
  });
});

describe("ClaudeAuth", () => {
  async function fakeClaude(script: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "harness-claude-"));
    const bin = join(dir, "claude");
    await writeFile(bin, `#!/bin/sh\n${script}\n`);
    await chmod(bin, 0o755);
    return bin;
  }

  it("asks the CLI for its status and never reads credentials itself", async () => {
    const bin = await fakeClaude(`[ "$1 $2 $3" = "auth status --json" ] && echo '{"loggedIn":false}' && exit 1`);
    const auth = new ClaudeAuth({ binaryPath: async () => bin, env: async () => ({ PATH: "/usr/bin:/bin" }) });
    expect(await auth.status()).toEqual({ kind: "signed-out", methods });
  });

  it("offers subscription sign-in only when enabled", () => {
    const env = async () => ({});
    const binaryPath = async () => "claude";
    expect(new ClaudeAuth({ binaryPath, env }).methods.map((m) => m.id)).toEqual(["console"]);
    expect(new ClaudeAuth({ binaryPath, env, subscriptionSignIn: true }).methods.map((m) => m.id)).toEqual([
      "console",
      "claudeai",
    ]);
  });

  it("refuses a method that is not offered", async () => {
    const auth = new ClaudeAuth({ binaryPath: async () => "claude", env: async () => ({}) });
    await expect(auth.login("claudeai")).rejects.toThrow(/not available/);
  });

  it("runs the CLI's own login and relays the URL it prints and the code", async () => {
    const bin = await fakeClaude(
      `if [ "$1 $2" = "auth login" ]; then echo "Open https://claude.ai/oauth/authorize?x=1 to sign in"; read code; [ "$code" = "abc123" ] && exit 0; exit 1; fi
       echo '{"loggedIn":true,"authMethod":"console"}'`,
    );
    const auth = new ClaudeAuth({ binaryPath: async () => bin, env: async () => ({ PATH: "/usr/bin:/bin" }) });
    const flow = await auth.login("console");
    expect(await flow.url).toBe("https://claude.ai/oauth/authorize?x=1");
    await flow.submitCode(" abc123 ");
    expect(await flow.done).toEqual({ kind: "signed-in", method: "console" });
  });
});

describe("claudeMode", () => {
  it("maps Harness modes to Claude Code's own", () => {
    expect(claudeMode({ mode: "ask", interaction: "default" })).toEqual({ permissionMode: "default" });
    expect(claudeMode({ mode: "auto-edit", interaction: "default" })).toEqual({ permissionMode: "acceptEdits" });
    expect(claudeMode({ mode: "full-auto", interaction: "default" })).toEqual({
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    });
    expect(claudeMode({ mode: "full-auto", interaction: "plan" })).toEqual({ permissionMode: "plan" });
  });
});
