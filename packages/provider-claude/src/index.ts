import { agentEnvironment, loginShellPath, resolveInstall } from "@harness/agent-host";
import type {
  AgentProvider,
  AgentSession,
  AgentStatus,
  Capabilities,
  InstallState,
  SessionOptions,
} from "@harness/protocol";
import type { SDKMessage, SettingSource } from "@anthropic-ai/claude-agent-sdk";

import { ClaudeAuth } from "./auth.ts";
import { ClaudeSession, type ClaudeSessionDeps } from "./session.ts";

export { ClaudeAuth, CLAUDE_METHODS, parseAuthStatus } from "./auth.ts";
export { ClaudeEventMapper } from "./mapper.ts";
export { approvalRequest, claudeMode, permissionResult, questionRequest, questionResult } from "./permissions.ts";
export { ClaudeSession, type ClaudeSessionDeps } from "./session.ts";
export type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

export interface ClaudeProviderConfig {
  /** Path to the user's `claude`, when they set one. Otherwise it is found on PATH. */
  readonly binaryPath?: string;
  /** A separate Claude Code config folder, for a second account. */
  readonly configDir?: string;
  /** Variables set on purpose for this instance, such as an API key or a router URL. */
  readonly env?: Readonly<Record<string, string>>;
  readonly settingSources?: SettingSource[];
  readonly onSdkMessage?: (message: SDKMessage) => void;
  readonly onPermission?: ClaudeSessionDeps["onPermission"];
}

const KNOWN_LOCATIONS = [
  ".local/bin/claude",
  ".claude/local/claude",
  "/opt/homebrew/bin/claude",
  "/usr/local/bin/claude",
];

export class ClaudeProvider implements AgentProvider {
  readonly id = "claude-code";
  readonly label = "Claude Code";
  readonly instructionsFile = "CLAUDE.md";
  readonly auth: ClaudeAuth;

  constructor(private readonly config: ClaudeProviderConfig = {}) {
    this.auth = new ClaudeAuth({
      binaryPath: () => this.#binaryPath(),
      env: () => this.#environment(),
    });
  }

  async install(): Promise<InstallState> {
    return resolveInstall({
      agent: "claude-code",
      executable: "claude",
      knownLocations: KNOWN_LOCATIONS,
      installHint: "Install Claude Code from https://claude.com/product/claude-code, then sign in.",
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
      plan: true,
      images: false,
      modes: ["ask", "auto-edit", "full-auto"],
      models: [
        { id: "sonnet", label: "Sonnet", isDefault: true },
        { id: "opus", label: "Opus" },
        { id: "haiku", label: "Haiku" },
      ],
    };
  }

  async open(options: SessionOptions): Promise<AgentSession> {
    const binaryPath = await this.#binaryPath();
    return new ClaudeSession(options, {
      binaryPath,
      env: await this.#environment(),
      ...(this.config.settingSources === undefined ? {} : { settingSources: this.config.settingSources }),
      ...(this.config.onSdkMessage === undefined ? {} : { onSdkMessage: this.config.onSdkMessage }),
      ...(this.config.onPermission === undefined ? {} : { onPermission: this.config.onPermission }),
    });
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
        // Claude Code keeps its task list (TaskCreate, TaskUpdate) to interactive
        // sessions unless this is set; Harness shows that list as the plan.
        CLAUDE_CODE_ENABLE_TODO_TOOLS: "true",
        ...this.config.env,
        ...(this.config.configDir === undefined ? {} : { CLAUDE_CONFIG_DIR: this.config.configDir }),
      },
    });
  }
}
