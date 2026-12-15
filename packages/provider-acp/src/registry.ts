import type { RuntimeMode } from "@harness/protocol";

/**
 * An agent Harness reaches through the Agent Client Protocol. Each runs as the
 * user installed it, signs in with its own CLI, and reads its own config.
 */
export interface AcpAgentSpec {
  readonly id: string;
  readonly label: string;
  /** Executable name looked up on the user's PATH. */
  readonly executable: string;
  readonly knownLocations: ReadonlyArray<string>;
  /** Arguments that start it speaking ACP on stdio. */
  readonly args: ReadonlyArray<string>;
  readonly installHint: string;
  readonly installUrl: string;
  /** The project instructions file it reads, and follows `@AGENTS.md` imports in (or AGENTS.md itself). */
  readonly instructionsFile?: string;
  /**
   * The agent's own sign-in command, run in a terminal the user types into.
   * Harness never sees what's entered there.
   */
  readonly login: { readonly label: string; readonly args: ReadonlyArray<string> };
  /**
   * The agent's session modes that match Harness's runtime modes, most
   * likely first. A runtime mode is offered only when the agent has one of these.
   */
  readonly modes: Partial<Record<RuntimeMode, ReadonlyArray<string>>>;
}

const HOMEBREW = ["/opt/homebrew/bin", "/usr/local/bin"];
const locations = (name: string, extra: ReadonlyArray<string> = []) => [
  ...HOMEBREW.map((dir) => `${dir}/${name}`),
  `.npm-global/bin/${name}`,
  `.local/bin/${name}`,
  ...extra,
];

export const ACP_AGENTS: ReadonlyArray<AcpAgentSpec> = [
  {
    id: "gemini",
    label: "Gemini CLI",
    executable: "gemini",
    knownLocations: locations("gemini"),
    args: ["--acp"],
    installHint: "Install Gemini CLI from https://geminicli.com, then sign in.",
    installUrl: "https://geminicli.com/docs/get-started/installation/",
    instructionsFile: "GEMINI.md",
    login: { label: "Sign in with Gemini CLI", args: [] },
    modes: { ask: ["default"], "auto-edit": ["autoEdit", "auto_edit"], "full-auto": ["yolo"] },
  },
  {
    id: "qwen",
    label: "Qwen Code",
    executable: "qwen",
    knownLocations: locations("qwen"),
    args: ["--acp"],
    installHint: "Install Qwen Code from https://github.com/QwenLM/qwen-code, then sign in.",
    installUrl: "https://github.com/QwenLM/qwen-code",
    instructionsFile: "QWEN.md",
    login: { label: "Sign in with Qwen Code", args: [] },
    modes: { ask: ["default"], "auto-edit": ["auto-edit", "autoEdit"], "full-auto": ["yolo"] },
  },
  {
    id: "opencode",
    label: "OpenCode",
    executable: "opencode",
    knownLocations: locations("opencode", [".opencode/bin/opencode"]),
    args: ["acp"],
    installHint: "Install OpenCode from https://opencode.ai, then sign in.",
    installUrl: "https://opencode.ai/docs/",
    instructionsFile: "AGENTS.md",
    login: { label: "Sign in with OpenCode", args: ["auth", "login"] },
    modes: {},
  },
  {
    id: "goose",
    label: "Goose",
    executable: "goose",
    knownLocations: locations("goose"),
    args: ["acp"],
    installHint: "Install Goose from https://block.github.io/goose, then configure a provider.",
    installUrl: "https://block.github.io/goose/docs/getting-started/installation",
    instructionsFile: "AGENTS.md",
    login: { label: "Configure Goose", args: ["configure"] },
    modes: { ask: ["approve", "smart_approve"], "full-auto": ["auto"] },
  },
  {
    id: "copilot",
    label: "GitHub Copilot CLI",
    executable: "copilot",
    knownLocations: locations("copilot"),
    args: ["--acp", "--stdio"],
    installHint: "Install GitHub Copilot CLI from https://github.com/features/copilot/cli, then sign in.",
    installUrl: "https://docs.github.com/copilot/how-tos/set-up/install-copilot-cli",
    instructionsFile: "AGENTS.md",
    login: { label: "Sign in with Copilot CLI", args: ["login"] },
    modes: {},
  },
];
