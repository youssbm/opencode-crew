import { describe, expect, test } from "bun:test";
import { parseRunners, runnerChecker } from "../src/runner-process.ts";

describe("parseRunners", () => {
  test("reads Windows and unix command lines", () => {
    const out = [
      '13644 "C:\\bun\\bun.exe" "C:\\plugin\\dist\\runner.js" "C:\\Users\\a b\\state\\task_3575ef1b"',
      "  812 /usr/bin/bun /opt/plugin/src/runner.ts /home/a/state/task_0a1b2c3d",
    ].join("\r\n");
    expect([...parseRunners(out)]).toEqual([
      [13644, "task_3575ef1b"],
      [812, "task_0a1b2c3d"],
    ]);
  });

  test("ignores other processes", () => {
    expect(parseRunners("12904 \n5 node runner.js /tmp/other\n6 bun test-runner.js\n7 cat /state/task_3575ef1b").size).toBe(0);
  });
});

describe("runnerChecker", () => {
  const setup = (runners: Map<number, string> | undefined, exists = true) => {
    const s = { time: 1000, lists: 0, runners };
    const check = runnerChecker(
      () => (s.lists++, s.runners && new Map(s.runners)),
      () => exists,
      () => s.time,
    );
    return { s, check };
  };

  test("a pid reused by another program or another task is not this runner", () => {
    const { check } = setup(new Map([[7, "task_bbbbbbbb"]]));
    expect(check(12904, "task_aaaaaaaa", 0)).toBe("no");
    expect(check(7, "task_aaaaaaaa", 0)).toBe("no");
    expect(check(7, "task_bbbbbbbb", 0)).toBe("yes");
  });

  test("a missing pid needs no process list", () => {
    const { s, check } = setup(new Map(), false);
    expect(check(7, "task_aaaaaaaa", 0)).toBe("no");
    expect(s.lists).toBe(0);
  });

  test("an unreadable process list is unknown, not dead", () => {
    expect(setup(undefined).check(7, "task_aaaaaaaa", 0)).toBe("unknown");
  });

  test("a list older than the pid record is not used to declare a runner gone", () => {
    const { s, check } = setup(new Map());
    expect(check(7, "task_aaaaaaaa", 0)).toBe("no");
    s.time = 1500;
    s.runners = new Map([[7, "task_aaaaaaaa"]]);
    expect(check(7, "task_aaaaaaaa", 1200)).toBe("yes");
  });

  test("matches are cached, and Infinity forces a new list", () => {
    const { s, check } = setup(new Map([[7, "task_aaaaaaaa"]]));
    check(7, "task_aaaaaaaa", 0);
    s.time += 10_000;
    expect(check(7, "task_aaaaaaaa", 0)).toBe("yes");
    expect(s.lists).toBe(1);
    s.runners = new Map();
    expect(check(7, "task_aaaaaaaa", Infinity)).toBe("no");
  });
});
