// @bun
// src/runner.ts
import { spawn, spawnSync } from "child_process";
import { existsSync, openSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

// src/session.ts
import { randomBytes } from "crypto";
var BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
function newSessionId(now = Date.now()) {
  const time = ~(BigInt(now) * 0x1000n + 1n) & 0xffffffffffffn;
  const tail = [...randomBytes(14)].map((b) => BASE62[b % 62]).join("");
  return `ses_${time.toString(16).padStart(12, "0")}${tail}`;
}
async function prepareSession(input, run) {
  const failed = (what, r) => new Error(`${what}: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`}`);
  let source = input.session_id;
  if (!source && input.continue) {
    const r = await run(["session", "list", "-n", "1"]);
    if (r.code !== 0)
      throw failed("could not find the session to continue", r);
    source = r.stdout.match(/\bses_\w+/)?.[0];
  }
  if (!source)
    return newSessionId();
  if (!input.fork)
    return source;
  const r = await run(["api", "session.fork", "--param", `sessionID=${source}`, "--data", "{}"]);
  const forked = r.stdout.match(/"data"\s*:\s*\{\s*"id"\s*:\s*"(ses_\w+)"/)?.[1];
  if (r.code !== 0 || !forked)
    throw failed(`could not fork session ${source}`, r);
  return forked;
}
function childrenOf(id, api) {
  const r = api(["api", "session.list", "--param", `parentID=${id}`]);
  try {
    return (JSON.parse(r.stdout).data ?? []).map((s) => s.id);
  } catch {
    return [];
  }
}
function stopSessions(root, api, o = {}) {
  const { sleep = (ms) => Bun.sleepSync(ms), now = Date.now, minMs = 8000, maxMs = 30000 } = o;
  const started = now();
  let quiet = 0;
  while (now() - started < maxMs) {
    const ids = [root];
    for (let i = 0;i < ids.length; i++)
      ids.push(...childrenOf(ids[i], api).filter((c) => !ids.includes(c)));
    let busy = false;
    let answered = true;
    for (const id of ids.reverse()) {
      const r = api(["api", "session.interrupt", "--param", `sessionID=${id}`]);
      if (/"interrupted"\s*:\s*true/.test(r.stdout))
        busy = true;
      else if (!/"interrupted"\s*:\s*false|SessionNotFoundError/.test(r.stdout + (r.stderr ?? "")))
        answered = false;
    }
    quiet = answered && !busy ? quiet + 1 : 0;
    if (quiet >= 2 && now() - started >= minMs)
      return true;
    sleep(1000);
  }
  return false;
}
var READ_ONLY_RULES = [
  { action: "*", resource: "*", effect: "deny" },
  ...["read", "glob", "grep", "skill"].map((action) => ({ action, resource: "*", effect: "allow" }))
];
var sameRules = (a, b) => a.length === b.length && a.every((r, i) => r.action === b[i].action && r.resource === b[i].resource && r.effect === b[i].effect);
var withoutReadOnly = (rules) => {
  const at = rules.length - READ_ONLY_RULES.length;
  return at >= 0 && sameRules(rules.slice(at), READ_ONLY_RULES) ? rules.slice(0, at) : rules;
};
async function setAccess(id, a, run) {
  if (!a.readOnly && !a.resumed)
    return;
  const parse = (r) => {
    try {
      return JSON.parse(r.stdout);
    } catch {
      return;
    }
  };
  const failed = (r) => new Error(`could not set permissions on session ${id}, so nothing was run: ${(r.stderr || r.stdout).trim().slice(0, 300) || `exit ${r.code}`}`);
  const get = () => run(["api", "session.get", "--param", `sessionID=${id}`]);
  const current = await get();
  const session = parse(current)?.data;
  if (!session) {
    if (parse(current)?._tag !== "SessionNotFoundError")
      throw failed(current);
    if (!a.readOnly)
      return;
    const body = { id, title: a.title, location: { directory: a.cwd }, permissions: READ_ONLY_RULES };
    const created = await run(["api", "session.create", "--data", JSON.stringify(body)]);
    if (!sameRules(parse(created)?.data?.permissions ?? [], READ_ONLY_RULES))
      throw failed(created);
    return;
  }
  const before = session.permissions ?? [];
  const base = withoutReadOnly(before);
  const wanted = a.readOnly ? [...base, ...READ_ONLY_RULES] : base;
  if (sameRules(before, wanted))
    return;
  const updated = await run(["api", "session.update", "--param", `sessionID=${id}`, "--data", JSON.stringify({ permissions: wanted })]);
  const after = await get();
  if (!sameRules(parse(after)?.data?.permissions ?? [], wanted))
    throw failed(updated.code === 0 ? after : updated);
}

// src/runner.ts
var dir = process.argv[2];
var specPath = join(dir, "spec.json");
var spec = JSON.parse(readFileSync(specPath, "utf8"));
writeFileSync(specPath, JSON.stringify({ ...spec, env: undefined, envScrubbed: true }));
writeFileSync(join(dir, "pid.txt"), String(process.pid));
var out = openSync(join(dir, "events.jsonl"), "a");
var err = openSync(join(dir, "stderr.log"), "a");
var timedOut = false;
var finished = false;
var stopping = false;
var child;
var done = (code, error) => {
  if (finished)
    return;
  finished = true;
  writeFileSync(join(dir, "exit.json"), JSON.stringify({ code, timedOut, error, finishedAt: Date.now() }));
  process.exit(0);
};
var cancelled = () => existsSync(join(dir, "cancel"));
function stop() {
  if (stopping || finished)
    return;
  stopping = true;
  if (child?.pid) {
    if (process.platform === "win32")
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    else
      child.kill("SIGTERM");
  }
  const api = (args) => {
    const r = spawnSync(spec.bin, args, { cwd: spec.cwd, env: spec.env, encoding: "utf8", windowsHide: true, timeout: 1e4 });
    return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  const sessionId = spec.sessionId ?? readFileSync(join(dir, "events.jsonl"), "utf8").match(/"sessionID"\s*:\s*"(ses_\w+)"/)?.[1];
  const stopped = !!sessionId && stopSessions(sessionId, api);
  done(null, stopped ? undefined : `could not confirm that opencode session ${sessionId ?? "(unknown)"} stopped`);
}
if (cancelled())
  done(null);
child = spawn(spec.bin, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ["ignore", out, err], windowsHide: true });
setTimeout(() => {
  if (stopping)
    return;
  timedOut = true;
  stop();
}, spec.timeoutMs);
setInterval(() => cancelled() && stop(), 500);
child.on("error", (e) => done(null, `failed to start '${spec.bin}': ${e.message}`));
child.on("close", (code) => {
  if (!stopping)
    done(code);
});
