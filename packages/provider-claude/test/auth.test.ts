import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ClaudeAuth, CLAUDE_METHODS, claudeMode, parseAuthStatus } from "../src/index.ts";

const methods = CLAUDE_METHODS;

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

  it("offers every sign-in method Claude Code has, subscription first", () => {
    expect(CLAUDE_METHODS.map((m) => m.id)).toEqual(["claudeai", "console"]);
  });

  it("refuses a method Claude Code doesn't have", async () => {
    const auth = new ClaudeAuth({ binaryPath: async () => "claude", env: async () => ({}) });
    await expect(auth.login("password")).rejects.toThrow(/no sign-in method/);
  });

  it("signs in inside Claude Code's own login, run in a terminal, never relaying codes", async () => {
    const env = { PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: "/tmp/claude-2" };
    const auth = new ClaudeAuth({ binaryPath: async () => "/opt/claude", env: async () => env });
    const flow = await auth.login("claudeai");
    expect(flow).toMatchObject({ kind: "terminal", command: { file: "/opt/claude", args: ["auth", "login", "--claudeai"], env } });
    expect(Object.keys(flow)).not.toContain("submitCode");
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
