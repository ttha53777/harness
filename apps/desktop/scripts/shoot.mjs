/**
 * Launches the built app with a throwaway data folder, runs a few steps and
 * saves screenshots. For looking at the interface while building it.
 *
 *   node scripts/shoot.mjs <out-dir> [--data <dir>] [--theme light|dark] [--steps <file.mjs>]
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { _electron as electron } from "playwright";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { data: { type: "string" }, theme: { type: "string" }, steps: { type: "string" } },
});
const out = resolve(positionals[0] ?? ".");
const data = values.data ?? (await mkdtemp(join(tmpdir(), "harness-shot-")));

const app = await electron.launch({
  args: [resolve(import.meta.dirname, "..")],
  env: { ...process.env, HARNESS_DATA_DIR: data },
});
const logs = [];
app.process().stdout?.on("data", (chunk) => logs.push(String(chunk)));
app.process().stderr?.on("data", (chunk) => logs.push(String(chunk)));
const page = await app.firstWindow();
page.on("console", (message) => {
  if (message.type() === "error" || message.type() === "warning") logs.push(`[console.${message.type()}] ${message.text()}`);
});
page.on("pageerror", (error) => logs.push(`[pageerror] ${error.message}`));
await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
if (values.theme) await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), values.theme);

const shot = async (name) => {
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(out, `${name}.png`) });
  console.log(`saved ${name}.png`);
};

try {
  await page.waitForTimeout(2500);
  if (values.steps) {
    const { default: steps } = await import(resolve(values.steps));
    await steps({ page, app, shot, data });
  } else {
    await shot("start");
  }
} catch (error) {
  console.error("STEP FAILED:", error.message);
  await shot("failure").catch(() => {});
} finally {
  console.log(`data: ${data}`);
  console.log(logs.join("").split("\n").filter((line) => line.trim()).slice(-40).join("\n"));
  await app.close();
}
