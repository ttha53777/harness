import { agentEnvironment, findExecutable, loginShellPath, probeVersion } from "@harness/agent-host";
import type {
  AgentAuth,
  AgentProvider,
  AgentSession,
  AgentStatus,
  AuthState,
  Capabilities,
  InstallState,
  LoginFlow,
  RuntimeMode,
  SessionOptions,
} from "@harness/protocol";
import type { AuthStatusResponse, InitializeResponse } from "@agentclientprotocol/sdk";

import { ACP_AGENTS, type AcpAgentSpec } from "./registry.ts";
import { AcpSession, connect, type AcpSessionDeps } from "./session.ts";

export { ACP_AGENTS, type AcpAgentSpec } from "./registry.ts";
export { AcpSession, AUTH_REQUIRED, connect, modeFor, PROTOCOL_VERSION } from "./session.ts";
export { AcpConnection, AcpRpcError, AcpClosedError } from "./rpc.ts";

export interface AcpProviderConfig {
  readonly binaryPath?: string;
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * One agent reached through the Agent Client Protocol. It runs as the user
 * installed it, reads its own config and credentials, and signs in only in
 * its own CLI.
 */
export class AcpProvider implements AgentProvider {
  readonly id: string;
  readonly label: string;
  readonly instructionsFile: string | undefined;
  /** Shown only when installed: these are extra agents, not ones Harness expects. */
  readonly optional = true;
  readonly installUrl: string;
  readonly auth: AgentAuth;
  #info: Promise<InitializeResponse> | undefined;

  constructor(
    readonly spec: AcpAgentSpec,
    private readonly config: AcpProviderConfig = {},
  ) {
    this.id = spec.id;
    this.label = spec.label;
    this.instructionsFile = spec.instructionsFile;
    this.installUrl = spec.installUrl;
    this.auth = {
      status: () => this.#authStatus(),
      login: (methodId) => this.#login(methodId),
      logout: async () => {
        throw new Error(`Sign out of ${spec.label} in ${spec.label} itself.`);
      },
    };
  }

  async install(): Promise<InstallState> {
    const path = await findExecutable(this.spec.executable, {
      knownLocations: this.spec.knownLocations,
      path: await loginShellPath(),
      ...(this.config.binaryPath === undefined ? {} : { override: this.config.binaryPath }),
    });
    if (!path) return { kind: "not-installed", installHint: this.spec.installHint };
    // ACP agents version on their own schedules; whether one speaks the
    // protocol is settled by the handshake, not by a version floor.
    const version = await probeVersion(path, await this.#environment()).catch(() => undefined);
    return { kind: "installed", path, version: version ?? "unknown" };
  }

  async status(): Promise<AgentStatus> {
    const install = await this.install();
    if (install.kind !== "installed") return { install };
    return { install, auth: await this.#authStatus() };
  }

  async capabilities(): Promise<Capabilities> {
    const info = await this.#handshake();
    const caps = info.agentCapabilities;
    const modes = (Object.keys(this.spec.modes) as RuntimeMode[]).filter((mode) => mode !== "ask");
    return {
      resume: Boolean(caps?.loadSession || caps?.sessionCapabilities?.resume),
      steer: false,
      rollback: false,
      fork: false,
      plan: false,
      images: Boolean(caps?.promptCapabilities?.image),
      // Whether the agent really has these is checked against its modes when a session opens.
      modes: ["ask", ...modes],
      models: [],
    };
  }

  async open(options: SessionOptions): Promise<AgentSession> {
    return AcpSession.open(options, await this.#deps());
  }

  async #deps(): Promise<AcpSessionDeps> {
    const install = await this.install();
    if (install.kind !== "installed") throw new Error(install.kind === "not-installed" ? install.installHint : install.detail);
    return { spec: this.spec, binaryPath: install.path, env: await this.#environment() };
  }

  /** Starts the agent just long enough to read what it supports. No session is opened. */
  #handshake(): Promise<InitializeResponse> {
    this.#info ??= (async () => {
      const { rpc, info } = await connect(await this.#deps());
      await rpc.close();
      return info;
    })();
    this.#info.catch(() => (this.#info = undefined));
    return this.#info;
  }

  async #authStatus(): Promise<AuthState> {
    const methods = [{ id: "cli", label: this.spec.login.label }];
    const unchecked: AuthState = {
      kind: "unchecked",
      detail: "Signs in with its own CLI. A session says if it needs you to.",
      methods,
    };
    let info: InitializeResponse;
    try {
      info = await this.#handshake();
    } catch (error) {
      return { kind: "unknown", detail: (error as Error).message };
    }
    if (!info.agentCapabilities?.auth?.status) return unchecked;
    // The agent can say without a session: ask it.
    const { rpc } = await connect(await this.#deps());
    try {
      const status = await rpc.request<AuthStatusResponse>("auth/status", {}, { timeoutMs: 15_000 });
      const account = status.accounts?.find((candidate) => candidate.active)?.label ?? status.accounts?.[0]?.label;
      if (status.state === "authenticated" || status.state === "not_required") {
        return { kind: "signed-in", method: "cli", ...(account ? { account } : {}) };
      }
      if (status.state === "unauthenticated") return { kind: "signed-out", methods };
      return unchecked;
    } catch {
      return unchecked;
    } finally {
      await rpc.close();
    }
  }

  async #login(methodId: string): Promise<LoginFlow> {
    if (methodId !== "cli") throw new Error(`Unknown sign-in method ${methodId}.`);
    const { binaryPath, env } = await this.#deps();
    return {
      kind: "terminal",
      id: `${this.id}-login`,
      command: { file: binaryPath, args: [...this.spec.login.args], env },
    };
  }

  async #environment(): Promise<Record<string, string>> {
    return agentEnvironment(process.env, { path: await loginShellPath(), configured: { ...this.config.env } });
  }
}

/** Every known ACP agent, as providers. */
export function acpProviders(): AcpProvider[] {
  return ACP_AGENTS.map((spec) => new AcpProvider(spec));
}
