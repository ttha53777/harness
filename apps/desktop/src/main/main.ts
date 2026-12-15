import { join } from "node:path";

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  MessageChannelMain,
  nativeTheme,
  shell,
  utilityProcess,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type UtilityProcess,
} from "electron";

import { Attention } from "./attention.ts";

app.setName("Harness");
// A data folder given in the environment holds the whole profile, so test runs
// stay apart from real use. Development builds keep their own profile too.
if (process.env.HARNESS_DATA_DIR) app.setPath("userData", process.env.HARNESS_DATA_DIR);
else if (!app.isPackaged) app.setPath("userData", join(app.getPath("appData"), "Harness Dev"));
if (!app.requestSingleInstanceLock()) app.quit();

const DEV_URL = process.env.ELECTRON_RENDERER_URL;
const RENDERER_FILE = join(import.meta.dirname, "../renderer/index.html");

// ---------------------------------------------------------------------------
// The daemon runs in its own process. If it crashes, it is restarted and
// every window reconnects; agents it was running are resumed on their next turn.

let daemon: UtilityProcess | undefined;
const attention = new Attention({ show: showSession });
let restarts = 0;
let quitting = false;

function startDaemon(): UtilityProcess {
  const child = utilityProcess.fork(join(import.meta.dirname, "daemon.js"), [], {
    serviceName: "Harness daemon",
    stdio: "pipe",
    env: { ...process.env, HARNESS_DATA_DIR: app.getPath("userData") },
  });
  child.stdout?.on("data", (chunk: Buffer) => process.stdout.write(`[daemon] ${chunk}`));
  child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(`[daemon] ${chunk}`));
  child.once("exit", (code) => {
    if (quitting) return;
    daemon = undefined;
    const delay = Math.min(30_000, 500 * 2 ** restarts++);
    console.error(`Daemon exited with ${code}; restarting in ${delay} ms.`);
    setTimeout(() => {
      daemon = startDaemon();
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send("daemon:restarted");
    }, delay);
  });
  child.once("spawn", () => setTimeout(() => (restarts = 0), 10_000));
  attention.connect(child);
  return child;
}

/** Gives the renderer a private channel straight to the daemon. */
function connect(event: IpcMainEvent): void {
  if (!trusted(event) || !daemon) return;
  const { port1, port2 } = new MessageChannelMain();
  daemon.postMessage({ type: "connect" }, [port1]);
  event.sender.postMessage("daemon:port", null, [port2]);
}

// ---------------------------------------------------------------------------
// Windows

function trusted(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const url = event.senderFrame?.url ?? "";
  return DEV_URL ? url.startsWith(DEV_URL) : url.startsWith("file://");
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 620,
    show: false,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 17 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#0f0f11" : "#ffffff",
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: true,
    },
  });
  window.once("ready-to-show", () => window.show());
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  if (DEV_URL) void window.loadURL(DEV_URL);
  else void window.loadFile(RENDERER_FILE);
  return window;
}

/** Brings Harness forward on a session, opening a window if none is open. */
function showSession(sessionId: string): void {
  let window = BrowserWindow.getAllWindows()[0];
  const send = (target: BrowserWindow) => target.webContents.send("app:select-session", sessionId);
  if (!window) {
    window = createWindow();
    const created = window;
    window.webContents.once("did-finish-load", () => send(created));
  } else {
    send(window);
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  app.focus({ steal: true });
}

function buildMenu(): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: "appMenu" },
      { role: "fileMenu" },
      { role: "editMenu" },
      {
        label: "View",
        submenu: [
          ...(DEV_URL ? [{ role: "reload" as const }, { role: "toggleDevTools" as const }, { type: "separator" as const }] : []),
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      },
      { role: "windowMenu" },
    ]),
  );
}

// ---------------------------------------------------------------------------
// Things only the main process may do, each checked and narrow.

ipcMain.on("daemon:connect", connect);

ipcMain.handle("dialog:openDirectory", async (event) => {
  if (!trusted(event)) return null;
  const window = BrowserWindow.fromWebContents(event.sender);
  const options = { title: "Open a repository", properties: ["openDirectory" as const, "createDirectory" as const] };
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  return result.canceled ? null : (result.filePaths[0] ?? null);
});

ipcMain.handle("shell:openExternal", async (event, url: unknown) => {
  if (!trusted(event) || typeof url !== "string" || !/^https:\/\//.test(url)) return false;
  await shell.openExternal(url);
  return true;
});

ipcMain.handle("theme:set", (event, theme: unknown) => {
  if (!trusted(event) || (theme !== "system" && theme !== "light" && theme !== "dark")) return;
  nativeTheme.themeSource = theme;
});

// ---------------------------------------------------------------------------

app.whenReady().then(() => {
  // No web permissions (camera, notifications from the page, and so on).
  app.on("web-contents-created", (_event, contents) => {
    contents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  });
  buildMenu();
  daemon = startDaemon();
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("second-instance", () => {
  const [window] = BrowserWindow.getAllWindows();
  if (window) {
    if (window.isMinimized()) window.restore();
    window.focus();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", (event) => {
  if (quitting || !daemon) return;
  // Let the daemon stop its agents cleanly, for up to three seconds.
  event.preventDefault();
  quitting = true;
  const child = daemon;
  const timer = setTimeout(() => child.kill(), 3_000);
  child.once("exit", () => {
    clearTimeout(timer);
    app.quit();
  });
  child.postMessage({ type: "shutdown" });
});
