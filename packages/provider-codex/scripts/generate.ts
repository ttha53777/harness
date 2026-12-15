/**
 * Regenerates the Codex app-server protocol types from the pinned Codex.
 *
 *   corepack pnpm --filter @harness/provider-codex generate
 *
 * Codex's generator writes extensionless relative imports; this project
 * resolves ESM strictly, so every relative import gains a `.ts` extension.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const out = join(root, "src", "generated");
const codex = join(root, "node_modules", ".bin", "codex");

rmSync(out, { recursive: true, force: true });
execFileSync(codex, ["app-server", "generate-ts", "--out", out], { stdio: "inherit" });
const version = execFileSync(codex, ["--version"], { encoding: "utf8" }).trim();

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : full.endsWith(".ts") ? [full] : [];
  });
}

let files = 0;
for (const file of walk(out)) {
  const text = readFileSync(file, "utf8").replace(
    /(from\s+["'])(\.{1,2}\/[^"']+?)(["'])/g,
    (_match, open: string, path: string, close: string) =>
      `${open}${path.endsWith(".ts") ? path : statSafe(join(file, "..", path)) ? `${path}/index.ts` : `${path}.ts`}${close}`,
  );
  writeFileSync(file, text);
  files++;
}
writeFileSync(join(out, "VERSION"), `${version}\n`);
console.log(`Generated ${files} files from ${version}`);

function statSafe(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
