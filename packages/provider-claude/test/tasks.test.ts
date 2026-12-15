import { describe, expect, it } from "vitest";

import { TaskList } from "../src/tools.ts";

describe("TaskList", () => {
  it("builds the plan from TaskCreate and TaskUpdate calls", () => {
    const tasks = new TaskList();
    expect(tasks.apply({ id: "t1", name: "TaskCreate", input: { subject: "Add the field", description: "…" } })).toEqual([
      { text: "Add the field", status: "pending" },
    ]);
    tasks.created("t1", { task: { id: "1", subject: "Add the field" } }, "");
    tasks.apply({ id: "t2", name: "TaskCreate", input: { subject: "Write the toggle", description: "…" } });
    tasks.created("t2", undefined, "Task #2 created successfully: Write the toggle");
    tasks.apply({ id: "t3", name: "TaskCreate", input: { subject: "Scratch", description: "…" } });
    tasks.created("t3", undefined, "created");

    expect(tasks.apply({ id: "u1", name: "TaskUpdate", input: { taskId: "1", status: "completed" } })).toEqual([
      { text: "Add the field", status: "completed" },
      { text: "Write the toggle", status: "pending" },
      { text: "Scratch", status: "pending" },
    ]);
    tasks.apply({ id: "u2", name: "TaskUpdate", input: { taskId: "2", status: "in_progress", subject: "Write togglePin" } });
    expect(tasks.apply({ id: "u3", name: "TaskUpdate", input: { taskId: "3", status: "deleted" } })).toEqual([
      { text: "Add the field", status: "completed" },
      { text: "Write togglePin", status: "in-progress" },
    ]);
  });

  it("ignores updates to tasks it never saw", () => {
    expect(new TaskList().apply({ id: "u", name: "TaskUpdate", input: { taskId: "9", status: "completed" } })).toBeUndefined();
  });

  it("still reads TodoWrite", () => {
    expect(
      new TaskList().apply({ id: "w", name: "TodoWrite", input: { todos: [{ content: "One", status: "in_progress", activeForm: "Doing one" }] } }),
    ).toEqual([{ text: "One", status: "in-progress" }]);
  });
});
