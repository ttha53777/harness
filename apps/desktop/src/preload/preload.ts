import { contextBridge, ipcRenderer } from "electron";

/** Hands the daemon channel to the page. The port goes straight to the daemon; main is not in the path. */
ipcRenderer.on("daemon:port", (event) => {
  window.postMessage("harness:daemon-port", "*", event.ports);
});
ipcRenderer.on("daemon:restarted", () => {
  window.postMessage("harness:daemon-restarted", "*");
});

const bridge = {
  connect: (): void => ipcRenderer.send("daemon:connect"),
  openDirectory: (): Promise<string | null> => ipcRenderer.invoke("dialog:openDirectory"),
  openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke("shell:openExternal", url),
  setTheme: (theme: "system" | "light" | "dark"): Promise<void> => ipcRenderer.invoke("theme:set", theme),
  /** Called when a notification asks to show a session. */
  onSelectSession: (callback: (sessionId: string) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, sessionId: unknown) => {
      if (typeof sessionId === "string") callback(sessionId);
    };
    ipcRenderer.on("app:select-session", listener);
    return () => ipcRenderer.removeListener("app:select-session", listener);
  },
  platform: process.platform,
};

export type Bridge = typeof bridge;

contextBridge.exposeInMainWorld("harness", bridge);
