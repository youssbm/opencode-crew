// Knowing the session id before a run starts, and stopping everything that session set in motion.
import { randomBytes } from "node:crypto";

export interface ApiResult {
  code: number | null;
  stdout: string;
  stderr?: string;
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Same shape as opencode's own ids (`ses_`, 12 hex of inverted time, 14 base62), so newer ones still sort first. */
export function newSessionId(now = Date.now()): string {
  const time = ~(BigInt(now) * 0x1000n + 1n) & 0xffffffffffffn;
  const tail = [...randomBytes(14)].map((b) => BASE62[b % 62]).join("");
  return `ses_${time.toString(16).padStart(12, "0")}${tail}`;
}

export interface SessionRequest {
  session_id?: string;
  continue?: boolean;
  fork?: boolean;
}

/**
 * The id the run will use, decided up front so it can be stopped before it has printed anything.
 * `opencode run --session <id>` continues that session, or creates it if it does not exist.
 */
export async function prepareSession(input: SessionRequest, run: (args: string[]) => Promise<ApiResult>): Promise<string> {
  const failed = (what: string, r: ApiResult) => new Error(`${what}: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`}`);
  let source = input.session_id;
  if (!source && input.continue) {
    const r = await run(["session", "list", "-n", "1"]);
    if (r.code !== 0) throw failed("could not find the session to continue", r);
    source = r.stdout.match(/\bses_\w+/)?.[0];
  }
  if (!source) return newSessionId();
  if (!input.fork) return source;
  const r = await run(["api", "session.fork", "--param", `sessionID=${source}`, "--data", "{}"]);
  const forked = r.stdout.match(/"data"\s*:\s*\{\s*"id"\s*:\s*"(ses_\w+)"/)?.[1];
  if (r.code !== 0 || !forked) throw failed(`could not fork session ${source}`, r);
  return forked;
}

export interface StopOptions {
  sleep?: (ms: number) => void;
  now?: () => number;
  /** Keep watching at least this long: a run killed during startup can still begin work a moment later. */
  minMs?: number;
  maxMs?: number;
}

function childrenOf(id: string, api: (args: string[]) => ApiResult): string[] {
  const r = api(["api", "session.list", "--param", `parentID=${id}`]);
  try {
    return (JSON.parse(r.stdout).data ?? []).map((s: { id: string }) => s.id);
  } catch {
    return [];
  }
}

/**
 * Interrupts a session and every subagent session under it, until two passes in a row find nothing running.
 * One pass is not enough: interrupting a subagent wakes its parent, which then carries on.
 * Returns false if the session was still busy, or the service never answered, when time ran out.
 */
export function stopSessions(root: string, api: (args: string[]) => ApiResult, o: StopOptions = {}): boolean {
  const { sleep = (ms: number) => Bun.sleepSync(ms), now = Date.now, minMs = 8000, maxMs = 30000 } = o;
  const started = now();
  let quiet = 0;
  while (now() - started < maxMs) {
    const ids = [root];
    for (let i = 0; i < ids.length; i++) ids.push(...childrenOf(ids[i]!, api).filter((c) => !ids.includes(c)));
    let busy = false;
    let answered = true;
    // Deepest first, so a parent woken by its subagent stopping is interrupted afterwards.
    for (const id of ids.reverse()) {
      const r = api(["api", "session.interrupt", "--param", `sessionID=${id}`]);
      if (/"interrupted"\s*:\s*true/.test(r.stdout)) busy = true;
      else if (!/"interrupted"\s*:\s*false|SessionNotFoundError/.test(r.stdout + (r.stderr ?? ""))) answered = false;
    }
    quiet = answered && !busy ? quiet + 1 : 0;
    if (quiet >= 2 && now() - started >= minMs) return true;
    sleep(1000);
  }
  return false;
}

/** Everything denied except looking. A denied tool is not even offered to the model, and `--auto` cannot override it. */
export const READ_ONLY_RULES = [
  { action: "*", resource: "*", effect: "deny" },
  ...["read", "glob", "grep", "skill"].map((action) => ({ action, resource: "*", effect: "allow" })),
];

interface Rule {
  action: string;
  resource: string;
  effect: string;
}

const sameRules = (a: Rule[], b: Rule[]) =>
  a.length === b.length && a.every((r, i) => r.action === b[i]!.action && r.resource === b[i]!.resource && r.effect === b[i]!.effect);

/** The rules without our read-only block, which is always appended at the end. */
const withoutReadOnly = (rules: Rule[]) => {
  const at = rules.length - READ_ONLY_RULES.length;
  return at >= 0 && sameRules(rules.slice(at), READ_ONLY_RULES) ? rules.slice(0, at) : rules;
};

export interface Access {
  readOnly: boolean;
  /** True for session_id / continue / fork, where the session may already carry rules. */
  resumed: boolean;
  cwd: string;
  title?: string;
}

/**
 * Makes the session's permissions match this run before it starts: restricts it for a read-only run, and lifts that
 * restriction again when a later run on the same session may write. Throws rather than start an unrestricted run.
 */
export async function setAccess(id: string, a: Access, run: (args: string[]) => Promise<ApiResult>): Promise<void> {
  if (!a.readOnly && !a.resumed) return;
  const parse = (r: ApiResult) => {
    try {
      return JSON.parse(r.stdout);
    } catch {
      return undefined;
    }
  };
  const failed = (r: ApiResult) =>
    new Error(`could not set permissions on session ${id}, so nothing was run: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`}`);
  const get = () => run(["api", "session.get", "--param", `sessionID=${id}`]);

  const current = await get();
  const session = parse(current)?.data;
  if (!session) {
    if (parse(current)?._tag !== "SessionNotFoundError") throw failed(current);
    if (!a.readOnly) return;
    const body = { id, title: a.title, location: { directory: a.cwd }, permissions: READ_ONLY_RULES };
    const created = await run(["api", "session.create", "--data", JSON.stringify(body)]);
    if (!sameRules(parse(created)?.data?.permissions ?? [], READ_ONLY_RULES)) throw failed(created);
    return;
  }

  const before: Rule[] = session.permissions ?? [];
  const base = withoutReadOnly(before);
  const wanted = a.readOnly ? [...base, ...READ_ONLY_RULES] : base;
  if (sameRules(before, wanted)) return;
  const updated = await run(["api", "session.update", "--param", `sessionID=${id}`, "--data", JSON.stringify({ permissions: wanted })]);
  const after = await get();
  if (!sameRules(parse(after)?.data?.permissions ?? [], wanted)) throw failed(updated.code === 0 ? after : updated);
}
