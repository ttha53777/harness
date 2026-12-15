import { agentEnvironment, loginShellPath, resolveInstall } from "@harness/agent-host";
import type {
  AgentProvider,
  AgentSession,
  AgentStatus,
  Capabilities,
  InstallState,
  ModelInfo,
  SessionOptions,
} from "@harness/protocol";

import { startAppServer } from "./app-server.ts";
import { CodexAuth } from "./auth.ts";
import type { ModelListResponse } from "./generated/v2/ModelListResponse.ts";
import { CodexSession } from "./session.ts";

export { startAppServer, type AppServer, type AppServerOptions } from "./app-server.ts";
export { authStateFromAccount, CodexAuth, CODEX_METHODS } from "./auth.ts";
export { codexPolicy, convertItem, failureFromTurnError } from "./items.ts";
export { RpcConnection, RpcError, RpcClosedError } from "./rpc.ts";
export { CodexSession, type CodexSessionDeps } from "./session.ts";

export interface CodexProviderConfig {
  readonly binaryPath?: string;
  /** A separate Codex home, for a second account. */
  readonly codexHome?: string;
  /** Variables set on purpose for this instance. */
  readonly env?: Readonly<Record<string, string>>;
}

const KNOWN_LOCATIONS = [
  ".local/bin/codex",
  "/opt/homebrew/bin/codex",
  "/usr/local/bin/codex",
  ".npm-global/bin/codex",
  // The ChatGPT desktop app ships the Codex CLI; use it when no other install is on PATH.
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
];

export class CodexProvider implements AgentProvider {
  readonly id = "codex";
  readonly label = "Codex";
  readonly instructionsFile = "AGENTS.md";
  readonly auth: CodexAuth;
  #models: Promise<ModelInfo[]> | undefined;

  constructor(private readonly config: CodexProviderConfig = {}) {
    this.auth = new CodexAuth({ binaryPath: () => this.#binaryPath(), env: () => this.#environment() });
  }

  async install(): Promise<InstallState> {
    return resolveInstall({
      agent: "codex",
      executable: "codex",
      knownLocations: KNOWN_LOCATIONS,
      installHint: "Install Codex from https://developers.openai.com/codex/cli, then sign in.",
      path: await loginShellPath(),
      ...(this.config.binaryPath === undefined ? {} : { override: this.config.binaryPath }),
    });
  }

  async status(): Promise<AgentStatus> {
    const install = await this.install();
    if (install.kind !== "installed") return { install };
    return { install, auth: await this.auth.status() };
  }

  async capabilities(): Promise<Capabilities> {
    return {
      resume: true,
      steer: true,
      rollback: false,
      fork: false,
      plan: false,
      images: false,
      modes: ["ask", "auto-edit", "full-auto"],
      models: await this.models().catch(() => []),
    };
  }

  /** Codex's own model list. Cached for the life of the provider. */
  models(): Promise<ModelInfo[]> {
    this.#models ??= (async () => {
      const server = await startAppServer({ binaryPath: await this.#binaryPath(), env: await this.#environment() });
      try {
        const response = await server.rpc.request<"model/list", ModelListResponse>("model/list", {}, { timeoutMs: 20_000 });
        return response.data
          .filter((model) => !model.hidden)
          .map((model) => ({
            id: model.id,
            label: model.displayName,
            ...(model.description ? { description: model.description } : {}),
            ...(model.isDefault ? { isDefault: true } : {}),
          }));
      } finally {
        await server.rpc.close();
      }
    })();
    this.#models.catch(() => (this.#models = undefined));
    return this.#models;
  }

  async open(options: SessionOptions): Promise<AgentSession> {
    return CodexSession.open(options, { binaryPath: await this.#binaryPath(), env: await this.#environment() });
  }

  async #binaryPath(): Promise<string> {
    const install = await this.install();
    if (install.kind === "installed") return install.path;
    throw new Error(install.kind === "not-installed" ? install.installHint : install.detail);
  }

  async #environment(): Promise<Record<string, string>> {
    return agentEnvironment(process.env, {
      path: await loginShellPath(),
      configured: {
        ...this.config.env,
        ...(this.config.codexHome === undefined ? {} : { CODEX_HOME: this.config.codexHome }),
      },
    });
  }
}
