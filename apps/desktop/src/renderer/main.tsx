import "@xterm/xterm/css/xterm.css";
import "./styles.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./components/App.tsx";
import { daemon } from "./lib/daemon.ts";
import { bootstrap, select } from "./lib/store.ts";

bootstrap();
daemon.connect();
window.harness.onSelectSession((id) => select({ kind: "session", id }));

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
