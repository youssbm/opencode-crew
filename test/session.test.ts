import { describe, expect, test } from "bun:test";
import { newSessionId, prepareSession, READ_ONLY_RULES, setAccess, stopSessions, type ApiResult } from "../src/session.ts";

const ok = (stdout: string): ApiResult => ({ code: 0, stdout });

describe("newSessionId", () => {
  test("matches opencode's shape and sorts newer first", () => {
    const older = newSessionId(1_796_000_000_000);
    const newer = newSessionId(1_796_000_001_000);
    expect(older).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(newer.slice(0, 16) < older.slice(0, 16)).toBe(true);
  });
});

describe("prepareSession", () => {
  const calls: string[][] = [];
  const run = (stdout: string) => async (args: string[]) => (calls.push(args), ok(stdout));

  test("a new run gets a fresh id without calling opencode", async () => {
    calls.length = 0;
    expect(await prepareSession({}, run(""))).toStartWith("ses_");
    expect(calls).toEqual([]);
  });
  test("session_id is used as is", async () => {
    expect(await prepareSession({ session_id: "ses_a" }, run(""))).toBe("ses_a");
  });
  test("continue picks the latest session, or a new one when there is none", async () => {
    expect(await prepareSession({ continue: true }, run("ses_last\ttitle\tdate"))).toBe("ses_last");
    expect(await prepareSession({ continue: true }, run("(no sessions)"))).toStartWith("ses_");
  });
  test("fork returns the forked id", async () => {
    expect(await prepareSession({ session_id: "ses_a", fork: true }, run('{"data":{"id":"ses_b","fork":{"sessionID":"ses_a"}}}'))).toBe("ses_b");
  });
  test("a failed fork throws instead of writing into the source session", async () => {
    expect(prepareSession({ session_id: "ses_a", fork: true }, run('{"_tag":"SessionNotFoundError"}'))).rejects.toThrow("could not fork");
  });
});

/** A service with parent -> child, where stopping the child wakes the parent once. */
function service() {
  const busy = new Set(["child"]);
  const interrupted: string[] = [];
  let pending = false;
  const api = (args: string[]): ApiResult => {
    const id = args[3]!.split("=")[1]!;
    if (args[1] === "session.list") return ok(JSON.stringify({ data: id === "parent" ? [{ id: "child" }] : [] }));
    const was = busy.delete(id);
    if (was) interrupted.push(id);
    if (was && id === "child") pending = true;
    return ok(JSON.stringify({ interrupted: was }));
  };
  const tick = () => {
    if (pending) busy.add("parent");
    pending = false;
  };
  return { api, busy, interrupted, tick };
}

function clock(onSleep: () => void = () => {}) {
  let t = 0;
  return { now: () => t, sleep: (ms: number) => ((t += ms), onSleep()) };
}

describe("stopSessions", () => {
  test("stops subagents, then the parent that their stopping woke", () => {
    const s = service();
    expect(stopSessions("parent", s.api, clock(s.tick))).toBe(true);
    expect(s.interrupted).toEqual(["child", "parent"]);
    expect(s.busy.size).toBe(0);
  });
  test("keeps watching long enough to catch work that starts late", () => {
    let calls = 0;
    const api = (args: string[]): ApiResult => (args[1] === "session.list" ? ok('{"data":[]}') : ok(JSON.stringify({ interrupted: ++calls === 4 })));
    expect(stopSessions("parent", api, clock())).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(6);
  });
  test("a session that never existed counts as stopped", () => {
    const api = (): ApiResult => ({ code: 1, stdout: '{"_tag":"SessionNotFoundError"}' });
    expect(stopSessions("parent", api, clock())).toBe(true);
  });
  test("reports failure when the service does not answer", () => {
    const api = (): ApiResult => ({ code: null, stdout: "" });
    expect(stopSessions("parent", api, clock())).toBe(false);
  });
});

/** The session endpoints, holding one session's permissions (undefined = no such session). */
function sessions(initial?: object[]) {
  const state = { rules: initial, calls: [] as string[] };
  const run = async (args: string[]): Promise<ApiResult> => {
    state.calls.push(args[1]!);
    if (args[1] === "session.create" || args[1] === "session.update") state.rules = JSON.parse(args.at(-1)!).permissions;
    if (!state.rules) return ok('{"_tag":"SessionNotFoundError"}');
    return ok(JSON.stringify({ data: { permissions: state.rules } }));
  };
  return { state, run };
}

describe("setAccess", () => {
  const at = { cwd: "/work", title: "t" };
  const userRule = { action: "shell", resource: "rm *", effect: "deny" };

  test("a new write run needs no calls", async () => {
    const s = sessions();
    await setAccess("ses_a", { ...at, readOnly: false, resumed: false }, s.run);
    expect(s.state.calls).toEqual([]);
  });
  test("a new read-only run creates a restricted session", async () => {
    const s = sessions();
    await setAccess("ses_a", { ...at, readOnly: true, resumed: false }, s.run);
    expect(s.state.rules).toEqual(READ_ONLY_RULES);
  });
  test("restricting and lifting keeps the session's own rules", async () => {
    const s = sessions([userRule]);
    await setAccess("ses_a", { ...at, readOnly: true, resumed: true }, s.run);
    expect(s.state.rules).toEqual([userRule, ...READ_ONLY_RULES]);
    await setAccess("ses_a", { ...at, readOnly: false, resumed: true }, s.run);
    expect(s.state.rules).toEqual([userRule]);
  });
  test("throws when the restriction does not take", async () => {
    const run = async (): Promise<ApiResult> => ok('{"data":{}}');
    expect(setAccess("ses_a", { ...at, readOnly: true, resumed: true }, run)).rejects.toThrow("nothing was run");
  });
});
