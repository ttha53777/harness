# Harness (codename)

A desktop environment for directing several AI coding agents at once. See
[docs/proposal.html](docs/proposal.html) for the product and technical direction.

Harness drives the agents people already have installed (Claude Code, Codex) and
never holds their credentials: sign-in always happens in the agent's own CLI.

## Layout

| Package | What it owns |
| --- | --- |
| `packages/protocol` | The contract every agent adapter implements: events, items, requests, capabilities |
| `packages/agent-host` | Finding agent installs, version checks, process groups, clean environments, the conformance checker |
| `packages/provider-claude` | Claude Code adapter, through the Claude Agent SDK and the user's own `claude` |
| `packages/provider-codex` | Codex adapter, through the user's own `codex app-server` |
| `packages/daemon` | Worktrees, saved state, sessions |

## Development

Requires Node 20.19 or newer (22+ recommended) and pnpm through corepack.

```sh
corepack pnpm install
corepack pnpm check      # typecheck + tests
```
