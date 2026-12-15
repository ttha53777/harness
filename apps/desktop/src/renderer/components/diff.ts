export interface DiffLine {
  readonly type: "add" | "del" | "ctx" | "note";
  readonly text: string;
  readonly oldNo?: number;
  readonly newNo?: number;
}

export interface DiffHunk {
  readonly header: string;
  readonly lines: DiffLine[];
}

export interface DiffFile {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: "added" | "deleted" | "modified" | "renamed";
  readonly binary: boolean;
  readonly hunks: DiffHunk[];
}

const unquote = (path: string) => (path.startsWith('"') ? (JSON.parse(path) as string) : path);

/** Parses `git diff` output into files and hunks with line numbers. */
export function parseDiff(patch: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: { -readonly [K in keyof DiffFile]: DiffFile[K] } | undefined;
  let hunk: DiffHunk | undefined;
  let oldNo = 0;
  let newNo = 0;

  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const match = line.match(/^diff --git (?:"?a\/)(.+?)"? (?:"?b\/)(.+?)"?$/);
      file = { path: unquote(match?.[2] ?? line.slice(11)), status: "modified", binary: false, hunks: [] };
      if (match && match[1] !== match[2]) file.oldPath = unquote(match[1]!);
      files.push(file);
      hunk = undefined;
      continue;
    }
    if (!file) continue;
    if (!hunk) {
      if (line.startsWith("new file mode")) file.status = "added";
      else if (line.startsWith("deleted file mode")) file.status = "deleted";
      else if (line.startsWith("rename from ")) {
        file.status = "renamed";
        file.oldPath = line.slice("rename from ".length);
      } else if (line.startsWith("Binary files ")) file.binary = true;
      else if (line.startsWith("+++ ") && line !== "+++ /dev/null") file.path = unquote(line.slice(4).replace(/^b\//, ""));
    }
    const header = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (header) {
      oldNo = Number(header[1]);
      newNo = Number(header[2]);
      hunk = { header: header[3]?.trim() ?? "", lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith("+")) hunk.lines.push({ type: "add", text: line.slice(1), newNo: newNo++ });
    else if (line.startsWith("-")) hunk.lines.push({ type: "del", text: line.slice(1), oldNo: oldNo++ });
    else if (line.startsWith(" ")) hunk.lines.push({ type: "ctx", text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
    else if (line.startsWith("\\")) hunk.lines.push({ type: "note", text: line.slice(2) });
  }
  return files;
}
