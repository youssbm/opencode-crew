import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWatch, probe, type Probe } from "../src/watch.ts";

const root = mkdtempSync(join(tmpdir(), "watch-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const task = (id: string, files: Record<string, string>) => {
  mkdirSync(join(root, id), { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, id, name), body);
};

describe("probe", () => {
  test("reads finished tasks without looking at processes", () => {
    const never = () => {
      throw new Error("no process check expected");
    };
    task("task_done", { "exit.json": '{"code":0}' });
    task("task_fail", { "exit.json": '{"code":1}' });
    task("task_slow", { "exit.json": '{"code":null,"timedOut":true}' });
    task("task_stop", { "exit.json": '{"code":null}', "meta.json": '{"cancelled":true}' });
    expect(probe(root, "task_done", 0, never)?.state).toBe("done");
    expect(probe(root, "task_fail", 0, never)).toMatchObject({ state: "failed", exit: 1 });
    expect(probe(root, "task_slow", 0, never)).toMatchObject({ state: "failed", exit: "timeout" });
    expect(probe(root, "task_stop", 0, never)?.state).toBe("cancelled");
  });

  test("a task is live only if its own runner is running", () => {
    task("task_open", { "pid.txt": "7" });
    expect(probe(root, "task_open", Date.now(), () => "yes")?.state).toBe("live");
    expect(probe(root, "task_open", Date.now(), () => "no")?.state).toBe("dead");
    expect(probe(root, "task_open", Date.now(), () => "unknown")).toBeUndefined();
  });
});

describe("createWatch", () => {
  const live = (id: string, idleSec = 0): Probe => ({ id, state: "live", idleSec });

  test("beats while tasks run, reports each ending once, then is done", () => {
    const tick = createWatch(600);
    expect(tick([live("task_a"), live("task_b")], "10:00:00")).toEqual({ lines: ["HEARTBEAT #1 10:00:00: 2 live: task_a task_b"], done: false });
    expect(tick([{ id: "task_a", state: "done", exit: 0, idleSec: 0 }, live("task_b")], "10:05:00").lines).toEqual([
      "NEWLY-DONE task_a exit=0",
      "HEARTBEAT #2 10:05:00: 1 live: task_b",
    ]);
    expect(tick([{ id: "task_b", state: "dead", idleSec: 0 }])).toEqual({ lines: ["NEWLY-DEAD task_b runner gone without exit.json"], done: true });
  });

  test("old finished or dead tasks are not announced", () => {
    expect(createWatch(600)([{ id: "task_old", state: "dead", idleSec: 0 }])).toEqual({ lines: [], done: true });
  });

  test("flags a quiet task once per quiet period", () => {
    const tick = createWatch(600);
    expect(tick([live("task_a", 700)]).lines[0]).toBe("STALE task_a no events for 700s");
    expect(tick([live("task_a", 1000)]).lines).toHaveLength(1);
    expect(tick([live("task_a", 5)]).lines).toHaveLength(1);
    expect(tick([live("task_a", 601)]).lines[0]).toBe("STALE task_a no events for 601s");
  });
});
