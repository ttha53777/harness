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

## Phase 0 exit test

Runs a real turn with each signed-in agent in its own worktree of a throwaway
repository, restarts from the saved database, and resumes each session to
check the agent remembers the first turn. It uses your own agent accounts.

```sh
corepack pnpm exit-test                     # both agents
corepack pnpm exit-test --login codex       # sign in through Codex first
corepack pnpm exit-test --agents claude     # one agent
```

`--codex packages/provider-codex/node_modules/.bin/codex` uses the pinned dev
copy of Codex when it isn't installed.

## Adapter conformance

`packages/agent-host/src/suite.ts` defines the scenarios every adapter must
pass (approve, decline, question, interrupt, process exit). Each adapter runs
them on scripted sessions and on real recorded ones:

```sh
corepack pnpm record:claude <name> "<prompt>" [--decline | --interrupt]
corepack pnpm record:codex  <name> "<prompt>" [--decline | --interrupt]
```

Recordings are scrubbed of paths, the username, account details and usage.
Check new fixtures before committing them.

Codex's protocol types in `packages/provider-codex/src/generated` come from the
pinned Codex: `corepack pnpm --filter @harness/provider-codex generate`.
