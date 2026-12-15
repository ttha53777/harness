import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { git } from "./git.ts";

/**
 * Project instructions, shared between agents. AGENTS.md holds them; every
 * agent that reads another file (CLAUDE.md, GEMINI.md, …) gets a one-line
 * import of it, which those agents follow natively. Nothing is injected at
 * runtime, so what an agent reads is always what's in the repository.
 */
export const SHARED_FILE = "AGENTS.md";
const IMPORT_LINE = `@${SHARED_FILE}`;

export interface InstructionReader {
  readonly id: string;
  readonly label: string;
  /** The file this agent reads at the root of a repository. */
  readonly file: string;
}

export interface InstructionFileView {
  readonly name: string;
  readonly exists: boolean;
  readonly content: string;
  /** It imports AGENTS.md, so it stays in step with it. */
  readonly imports: boolean;
}

export interface InstructionsView {
  /** The checkout's branch, where saving commits; null when detached. */
  readonly branch: string | null;
  readonly files: InstructionFileView[];
  /** `shared`: every agent reads AGENTS.md. `partial`: some don't, or files differ. `none`: no instructions. */
  readonly state: "shared" | "partial" | "none";
  /** What AGENTS.md would hold: today's shared text, or the other files' text brought together. */
  readonly proposed: string;
  readonly agents: ReadonlyArray<{ readonly id: string; readonly label: string; readonly file: string; readonly reads: boolean }>;
  /** Instruction files with changes not committed yet. */
  readonly uncommitted: string[];
}

function importsShared(content: string): boolean {
  return content.split("\n").some((line) => line.trim() === IMPORT_LINE || line.trim() === `@./${SHARED_FILE}`);
}

function withoutImport(content: string): string {
  return content
    .split("\n")
    .filter((line) => line.trim() !== IMPORT_LINE && line.trim() !== `@./${SHARED_FILE}`)
    .join("\n")
    .trim();
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

function fileNames(readers: ReadonlyArray<InstructionReader>): string[] {
  return [SHARED_FILE, ...new Set(readers.map((reader) => reader.file).filter((file) => file !== SHARED_FILE))];
}

export async function readInstructions(repo: string, readers: ReadonlyArray<InstructionReader>): Promise<InstructionsView> {
  const files: InstructionFileView[] = [];
  for (const name of fileNames(readers)) {
    const content = await readOptional(join(repo, name));
    files.push({ name, exists: content !== undefined, content: content ?? "", imports: content !== undefined && importsShared(content) });
  }
  const shared = files[0]!;
  const pointers = files.slice(1);

  const parts = [shared.exists ? shared.content.trim() : ""];
  for (const pointer of pointers) {
    if (!pointer.exists || pointer.imports) continue;
    const text = withoutImport(pointer.content);
    if (text && !parts.some((part) => part.includes(text))) parts.push(text);
  }
  const proposed = parts.filter(Boolean).join("\n\n");

  const reads = (file: string) => files.find((candidate) => candidate.name === file)?.exists ?? false;
  const anyExists = files.some((file) => file.exists);
  const inSync = shared.exists && pointers.every((pointer) => pointer.exists && pointer.imports);

  const branch = await git(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]).then(
    (out) => out.trim() || null,
    () => null,
  );
  const status = await git(repo, ["status", "--porcelain", "--", ...files.map((file) => file.name)]).catch(() => "");
  const uncommitted = status
    .split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3).trim());

  return {
    branch,
    files,
    state: !anyExists ? "none" : inSync ? "shared" : "partial",
    proposed,
    agents: readers.map((reader) => ({ id: reader.id, label: reader.label, file: reader.file, reads: reads(reader.file) })),
    uncommitted,
  };
}

/**
 * Writes the shared instructions to AGENTS.md and points every other agent's
 * file at it, then commits just those files to the checkout's branch.
 */
export async function saveInstructions(
  repo: string,
  readers: ReadonlyArray<InstructionReader>,
  input: { readonly content: string; readonly commit: boolean },
): Promise<string[]> {
  const before = await readInstructions(repo, readers);
  if (input.commit && !before.branch) throw new Error("The repository isn't on a branch, so there's nowhere to commit.");
  const written: string[] = [];
  const shared = `${input.content.trim()}\n`;
  if (before.files[0]!.content !== shared) {
    await writeFile(join(repo, SHARED_FILE), shared);
    written.push(SHARED_FILE);
  }
  for (const pointer of before.files.slice(1)) {
    if (pointer.exists && pointer.imports) continue;
    // Its own text moved into AGENTS.md (it was part of `proposed`), so it now only imports.
    await writeFile(join(repo, pointer.name), `${IMPORT_LINE}\n`);
    written.push(pointer.name);
  }
  if (input.commit) {
    const toCommit = [...new Set([...written, ...before.uncommitted])];
    if (toCommit.length > 0) {
      await git(repo, ["add", "--", ...toCommit]);
      await git(repo, ["commit", "-q", "-m", "Share agent instructions in AGENTS.md", "--", ...toCommit]);
    }
  }
  return written;
}
