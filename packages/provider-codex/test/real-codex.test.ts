import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CodexAuth, CodexProvider } from "../src/index.ts";

/**
 * Runs against the Codex pinned as a dev dependency, in a throwaway CODEX_HOME,
 * so it never touches a real Codex setup. Covers the parts that need no
 * signed-in account; turn fixtures need a Codex sign-in to record.
 */
const pinned = join(import.meta.dirname, "..", "node_modules", ".bin", "codex");

describe.skipIf(!existsSync(pinned))("real codex app-server (pinned)", () => {
  let home: string;
  let env: Record<string, string>;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "harness-codex-home-"));
    env = { PATH: process.env.PATH ?? "", HOME: home, CODEX_HOME: home };
  });

  afterAll(async () => {
    await rm(home, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  });

  it("reports a fresh install as signed out, offering ChatGPT sign-in", async () => {
    const auth = new CodexAuth({ binaryPath: async () => pinned, env: async () => env });
    expect(await auth.status()).toEqual({
      kind: "signed-out",
      methods: [
        { id: "chatgpt", label: "ChatGPT account" },
        { id: "chatgptDeviceCode", label: "ChatGPT account, with a code" },
      ],
    });
  }, 60_000);

  it("starts Codex's own browser sign-in and can cancel it", async () => {
    const auth = new CodexAuth({ binaryPath: async () => pinned, env: async () => env });
    const flow = await auth.login("chatgpt");
    expect(await flow.url).toMatch(/^https:\/\/auth\.openai\.com\//);
    expect(flow.acceptsCode).toBe(false);
    await flow.cancel();
    expect((await flow.done).kind).toBe("signed-out");
  }, 60_000);

  it("lists Codex's models", async () => {
    const provider = new CodexProvider({ binaryPath: pinned, codexHome: home, env: { HOME: home } });
    const models = await provider.models();
    expect(models.length).toBeGreaterThan(0);
    expect(models[0]).toMatchObject({ id: expect.any(String), label: expect.any(String) });
  }, 60_000);
});
