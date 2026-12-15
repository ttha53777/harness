import type { AgentView, LoginStart } from "@harness/daemon";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { Copy, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { daemon } from "../lib/daemon.ts";
import { agentReady, attempt, onTerminal, toast, useStore, visibleAgents } from "../lib/store.ts";
import { terminalTheme as themeFor } from "./Terminal.tsx";
import { Button, cx, Dialog, IconButton } from "./ui.tsx";

const INSTALL_URLS: Record<string, string> = {
  "claude-code": "https://code.claude.com/docs/en/setup",
  codex: "https://developers.openai.com/codex/cli",
};

function statusLine(agent: AgentView): string {
  const install = agent.status.install;
  if (install.kind === "not-installed") return "Not installed";
  if (install.kind === "unsupported-version") return `Version ${install.version} is too old. Update to ${install.minimum} or newer.`;
  const auth = agent.status.auth;
  if (!auth) return `Version ${install.version}`;
  if (auth.kind === "signed-in") {
    const plan = auth.plan ? `${auth.plan.charAt(0).toUpperCase()}${auth.plan.slice(1)} plan` : null;
    return ["Signed in", auth.account, plan].filter(Boolean).join(" · ");
  }
  if (auth.kind === "signed-out") return "Not signed in";
  if (auth.kind === "unchecked") return `Version ${install.version} · ${auth.detail}`;
  return auth.detail;
}

/** One agent: whether it's installed and signed in, and the way to fix it if not. */
export function AgentRow({ agent, onSignIn }: { readonly agent: AgentView; readonly onSignIn: (agent: AgentView, methodId: string) => void }) {
  const ready = agentReady(agent);
  const auth = agent.status.auth;
  return (
    <div className="flex items-center gap-3 py-3">
      <span className={cx("size-2 shrink-0 rounded-full", ready ? "bg-ok" : "border-[1.5px] border-ink3")} />
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-medium">{agent.label}</div>
        <div className="truncate text-[12px] text-ink3">{statusLine(agent)}</div>
      </div>
      {agent.status.install.kind !== "installed" ? (
        <Button size="sm" onClick={() => void window.harness.openExternal(agent.installUrl ?? INSTALL_URLS[agent.id] ?? "https://www.google.com/search?q=" + encodeURIComponent(agent.label))}>
          How to install
        </Button>
      ) : auth?.kind === "signed-out" ? (
        <div className="flex gap-1.5">
          {auth.methods.map((method, index) => (
            <Button key={method.id} size="sm" variant={index === 0 ? "primary" : "secondary"} onClick={() => onSignIn(agent, method.id)}>
              {method.label}
            </Button>
          ))}
        </div>
      ) : auth?.kind === "unchecked" ? (
        <Button size="sm" variant="ghost" onClick={() => onSignIn(agent, auth.methods[0]!.id)}>
          {auth.methods[0]!.label}
        </Button>
      ) : ready ? (
        <Button size="sm" variant="ghost" onClick={() => void attempt(daemon.request("agents.logout", { agentId: agent.id }))}>
          Sign out
        </Button>
      ) : null}
    </div>
  );
}

export function AgentList({ onSignIn }: { readonly onSignIn: (agent: AgentView, methodId: string) => void }) {
  const all = useStore((s) => s.agents);
  const agents = visibleAgents(all);
  const extra = all.filter((agent) => agent.optional && agent.status.install.kind === "not-installed");
  return (
    <div>
      <div className="divide-y divide-line">
        {agents.map((agent) => (
          <AgentRow key={agent.id} agent={agent} onSignIn={onSignIn} />
        ))}
        {all.length === 0 && <p className="shimmer py-3 text-[13px]">Looking for agents on this Mac</p>}
      </div>
      {extra.length > 0 && (
        <p className="mt-2 text-[12px] leading-[1.55] text-ink3">
          Harness also works with{" "}
          {extra.map((agent, index) => (
            <span key={agent.id}>
              <button className="underline decoration-line-strong underline-offset-2 hover:text-ink2" onClick={() => void window.harness.openExternal(agent.installUrl ?? "")}>
                {agent.label}
              </button>
              {index < extra.length - 2 ? ", " : index === extra.length - 2 ? " and " : ""}
            </span>
          ))}{" "}
          through the Agent Client Protocol. Install one and it shows up here.
        </p>
      )}
    </div>
  );
}

export function AgentsDialog({ open, onOpenChange }: { readonly open: boolean; readonly onOpenChange: (open: boolean) => void }) {
  const [login, setLogin] = useState<{ agent: AgentView; methodId: string } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  return (
    <>
      <Dialog
        open={open && !login}
        onOpenChange={onOpenChange}
        title="Agents"
        description="Harness runs the agents installed on this Mac. They sign in with their own logins, and Harness never sees your credentials."
        width={540}
      >
        <AgentList onSignIn={(agent, methodId) => setLogin({ agent, methodId })} />
        <div className="mt-3 flex justify-between">
          <Button
            variant="ghost"
            size="sm"
            disabled={refreshing}
            onClick={() => {
              setRefreshing(true);
              void attempt(daemon.request("agents.refresh")).finally(() => setRefreshing(false));
            }}
          >
            <RefreshCw size={12} className={refreshing ? "animate-spin" : ""} /> Check again
          </Button>
          <Button onClick={() => onOpenChange(false)}>Done</Button>
        </div>
      </Dialog>
      {login && <LoginDialog agent={login.agent} methodId={login.methodId} onClose={() => setLogin(null)} />}
    </>
  );
}

/**
 * The agent's own sign-in. A terminal login runs the agent's CLI in a real
 * terminal: anything typed or pasted goes to the agent, never through Harness.
 */
export function LoginDialog({ agent, methodId, onClose }: { readonly agent: AgentView; readonly methodId: string; readonly onClose: () => void }) {
  const [start, setStart] = useState<LoginStart | undefined>();
  const [exited, setExited] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const result = useStore((s) => s.loginResults[agent.id]);
  const startedAt = useRef(Date.now());

  useEffect(() => {
    useStore.setState((s) => {
      const loginResults = { ...s.loginResults };
      delete loginResults[agent.id];
      return { loginResults };
    });
    startedAt.current = Date.now();
    let disposed = false;
    let cleanup = () => {};
    void (async () => {
      const term = new Terminal({
        fontFamily: "Geist Mono, ui-monospace, Menlo, monospace",
        fontSize: 12.5,
        lineHeight: 1.25,
        cursorBlink: true,
        theme: themeFor(),
        allowProposedApi: false,
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      const begun = await attempt(daemon.request("agents.login", { agentId: agent.id, methodId, cols: 90, rows: 22 }));
      if (disposed || !begun) {
        term.dispose();
        if (!begun) onClose();
        return;
      }
      setStart(begun);
      if (begun.kind !== "terminal") return;
      // Wait a frame so the host has its size.
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (disposed || !host.current) return;
      term.open(host.current);
      fit.fit();
      void daemon.request("terminal.resize", { id: begun.terminalId, cols: term.cols, rows: term.rows }).catch(() => undefined);
      term.focus();
      const input = term.onData((data) => void daemon.request("terminal.write", { id: begun.terminalId, data }).catch(() => undefined));
      const off = onTerminal((event) => {
        if (event.id !== begun.terminalId) return;
        if (event.type === "terminal.output") term.write(event.data);
        else setExited(true);
      });
      // Links the CLI prints open in the browser.
      const links = term.registerLinkProvider({
        provideLinks(line, callback) {
          const text = term.buffer.active.getLine(line - 1)?.translateToString(true) ?? "";
          const found = [...text.matchAll(/https:\/\/\S+/g)].map((match) => ({
            text: match[0],
            range: { start: { x: (match.index ?? 0) + 1, y: line }, end: { x: (match.index ?? 0) + match[0].length, y: line } },
            activate: (_event: MouseEvent, url: string) => void window.harness.openExternal(url),
          }));
          callback(found);
        },
      });
      cleanup = () => {
        input.dispose();
        links.dispose();
        off();
        void daemon.request("terminal.close", { id: begun.terminalId }).catch(() => undefined);
        term.dispose();
      };
    })();
    return () => {
      disposed = true;
      cleanup();
    };
  }, [agent.id, methodId]);

  useEffect(() => {
    if (!result) return;
    if (result.kind === "signed-in") {
      toast(`${agent.label} is signed in.`);
      onClose();
    }
  }, [result]);

  const browser = start?.kind === "browser" ? start : undefined;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Sign in to ${agent.label}`}
      description={
        browser
          ? `${agent.label} finishes signing in through your browser and keeps the result itself.`
          : `This is ${agent.label}'s own sign-in, running in a terminal. Follow its steps; if it shows a code, paste it here. It goes straight to ${agent.label}.`
      }
      width={browser ? 480 : 720}
    >
      {browser ? (
        <div className="flex flex-col gap-3">
          {browser.userCode && (
            <div className="flex items-center justify-between rounded-pop border border-line bg-sunk px-4 py-3">
              <div>
                <div className="text-[12px] text-ink3">Enter this code on the sign-in page</div>
                <div className="selectable font-mono text-[20px] font-medium tracking-[0.12em]">{browser.userCode}</div>
              </div>
              <IconButton label="Copy code" onClick={() => void navigator.clipboard.writeText(browser.userCode ?? "")}>
                <Copy size={14} />
              </IconButton>
            </div>
          )}
          <div className="flex items-center justify-between gap-3">
            <span className="shimmer text-[13px]">Waiting for you to finish in the browser</span>
            {browser.url && (
              <Button variant="primary" onClick={() => void window.harness.openExternal(browser.url!)}>
                Open sign-in page
              </Button>
            )}
          </div>
        </div>
      ) : (
        <>
          <div ref={host} className="h-[360px] overflow-hidden rounded-pop border border-line bg-sunk" />
          <div className="mt-3 flex items-center justify-between">
            <span className="text-[12px] text-ink3">
              {exited
                ? result && result.kind !== "signed-in"
                  ? `${agent.label} still isn't signed in. Try again, or pick another method.`
                  : "Checking…"
                : "Links open in your browser."}
            </span>
            <Button onClick={onClose}>{exited ? "Close" : "Cancel"}</Button>
          </div>
        </>
      )}
    </Dialog>
  );
}
