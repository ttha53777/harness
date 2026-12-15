/// <reference types="vite/client" />
import type { Bridge } from "../preload/preload.ts";

declare global {
  interface Window {
    readonly harness: Bridge;
  }
}
