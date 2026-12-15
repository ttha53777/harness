import { describe, expect, it } from "vitest";

import { displayCommand } from "../src/items.ts";

describe("displayCommand", () => {
  it("takes off the shell wrapper Codex adds", () => {
    expect(displayCommand("/bin/zsh -lc 'cat notes.ts'")).toBe("cat notes.ts");
    expect(displayCommand(`/bin/zsh -lc "git status --short && rg --files -g 'notes.ts'"`)).toBe("git status --short && rg --files -g 'notes.ts'");
    expect(displayCommand("/bin/bash -c 'ls -la'")).toBe("ls -la");
    expect(displayCommand(`bash -lc "echo \\"hi\\" \\$HOME"`)).toBe(`echo "hi" $HOME`);
    expect(displayCommand(`/bin/zsh -lc 'echo '\\''quoted'\\'''`)).toBe("echo 'quoted'");
  });

  it("leaves anything else as it came", () => {
    expect(displayCommand("git diff")).toBe("git diff");
    expect(displayCommand("/bin/zsh -lc 'a' && b 'c'")).toBe("/bin/zsh -lc 'a' && b 'c'");
    expect(displayCommand(`/bin/zsh -lc "a" "b"`)).toBe(`/bin/zsh -lc "a" "b"`);
  });
});
