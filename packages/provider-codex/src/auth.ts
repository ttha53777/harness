import { randomUUID } from "node:crypto";

import type { AgentAuth, AuthMethod, AuthState, LoginFlow } from "@harness/protocol";

import { startAppServer, type AppServer, type AppServerOptions } from "./app-server.ts";
import type { AccountLoginCompletedNotification } from "./generated/v2/AccountLoginCompletedNotification.ts";
import type { GetAccountResponse } from "./generated/v2/GetAccountResponse.ts";
import type { LoginAccountResponse } from "./generated/v2/LoginAccountResponse.ts";

export interface CodexAuthOptions {
  readonly binaryPath: () => Promise<string>;
  readonly env: () => Promise<Record<string, string>>;
  /** Replaces `startAppServer`, for tests. */
  readonly startServer?: (options: AppServerOptions) => Promise<AppServer>;
}

/**
 * ChatGPT sign-in through Codex's own login. API keys are not taken in
 * Harness: users who bill by API key run `codex login --with-api-key` in a
 * terminal, so the key never passes through Harness.
 */
export const CODEX_METHODS: ReadonlyArray<AuthMethod> = [
  { id: "chatgpt", label: "ChatGPT account" },
  { id: "chatgptDeviceCode", label: "ChatGPT account, with a code" },
];

export function authStateFromAccount(response: GetAccountResponse): AuthState {
  const account = response.account;
  if (account === null) {
    return response.requiresOpenaiAuth ? { kind: "signed-out", methods: CODEX_METHODS } : { kind: "signed-in", method: "none" };
  }
  switch (account.type) {
    case "chatgpt":
      return {
        kind: "signed-in",
        method: "chatgpt",
        ...(account.email ? { account: account.email } : {}),
        plan: account.planType,
      };
    default:
      return { kind: "signed-in", method: account.type };
  }
}

/**
 * Sign-in for the user's own Codex. Each call starts a short-lived
 * `codex app-server` and uses its `account/*` methods, so Codex keeps owning
 * its credentials (its own auth.json or keychain entry).
 */
export class CodexAuth implements AgentAuth {
  constructor(private readonly options: CodexAuthOptions) {}

  async #server(): Promise<AppServer> {
    return (this.options.startServer ?? startAppServer)({
      binaryPath: await this.options.binaryPath(),
      env: await this.options.env(),
    });
  }

  async status(): Promise<AuthState> {
    const server = await this.#server();
    try {
      return authStateFromAccount(
        await server.rpc.request<"account/read", GetAccountResponse>("account/read", {}, { timeoutMs: 20_000 }),
      );
    } finally {
      await server.rpc.close();
    }
  }

  async login(methodId: string): Promise<LoginFlow> {
    if (methodId !== "chatgpt" && methodId !== "chatgptDeviceCode") {
      throw new Error(`Sign-in method "${methodId}" is not available.`);
    }
    const server = await this.#server();
    let completed: (notification: AccountLoginCompletedNotification | undefined) => void = () => {};
    const completion = new Promise<AccountLoginCompletedNotification | undefined>((resolve) => (completed = resolve));
    server.rpc.onNotification((notification) => {
      if (notification.method === "account/login/completed") {
        completed(notification.params as AccountLoginCompletedNotification);
      }
    });
    void server.rpc.closed.then(() => completed(undefined));

    let response: LoginAccountResponse;
    try {
      response = await server.rpc.request<"account/login/start", LoginAccountResponse>(
        "account/login/start",
        { type: methodId },
        { timeoutMs: 30_000 },
      );
    } catch (error) {
      await server.rpc.close();
      throw error;
    }
    const loginId = "loginId" in response ? response.loginId : undefined;
    const url =
      response.type === "chatgpt" ? response.authUrl : response.type === "chatgptDeviceCode" ? response.verificationUrl : undefined;
    const userCode = response.type === "chatgptDeviceCode" ? response.userCode : undefined;

    const done = completion.then(async () => {
      await server.rpc.close();
      return this.status();
    });

    return {
      id: loginId ?? randomUUID(),
      url: Promise.resolve(url),
      userCode: Promise.resolve(userCode),
      acceptsCode: false,
      submitCode: async () => {
        throw new Error("Codex sign-in finishes in the browser; there is no code to paste.");
      },
      done,
      cancel: async () => {
        if (loginId !== undefined && !server.rpc.isClosed) {
          await server.rpc.request("account/login/cancel", { loginId }, { timeoutMs: 10_000 }).catch(() => undefined);
        }
        await server.rpc.close();
        await done.catch(() => undefined);
      },
    };
  }

  async logout(): Promise<AuthState> {
    const server = await this.#server();
    try {
      await server.rpc.request("account/logout", undefined, { timeoutMs: 20_000 });
    } finally {
      await server.rpc.close();
    }
    return this.status();
  }
}
