#!/usr/bin/env bun
// @bun

// src/watch.ts
import { existsSync as existsSync2, readdirSync, statSync as statSync2 } from "fs";
import { join as join2 } from "path";

// src/runner-process.ts
import { spawnSync } from "child_process";
function parseRunners(output) {
  const runners = new Map;
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s.*\brunner\.(?:js|ts)\b.*[\\/](task_[0-9a-f]{8})(?![0-9a-f])/);
    if (m)
      runners.set(Number(m[1]), m[2]);
  }
  return runners;
}
var listRunners = () => {
  const [bin, args] = process.platform === "win32" ? [
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process -Filter 'CommandLine like ''%runner.%''' -ErrorAction Stop | ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.CommandLine }"
    ]
  ] : ["ps", ["-A", "-ww", "-o", "pid=,args="]];
  const r = spawnSync(bin, args, { encoding: "utf8", windowsHide: true, timeout: 15000 });
  return r.status === 0 ? parseRunners(r.stdout) : undefined;
};
var exists = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
var HIT_MS = 30000;
var MISS_MS = 2000;
function runnerChecker(list = listRunners, pidExists = exists, now = Date.now) {
  let snap;
  return (pid, taskId, since) => {
    if (!pidExists(pid))
      return "no";
    const hit = snap?.runners?.get(pid) === taskId;
    if (!snap || now() - snap.at > (hit ? HIT_MS : MISS_MS) || !hit && snap.at <= since || since === Infinity)
      snap = { at: now(), runners: list() };
    if (!snap.runners)
      return "unknown";
    return snap.runners.get(pid) === taskId ? "yes" : "no";
  };
}
var runnerState = runnerChecker();

// src/state.ts
import { existsSync, readFileSync, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";
var STATE_DIR = process.env.OPENCODE_DELEGATE_STATE || join(homedir(), ".claude-opencode-delegate-state");
var readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return;
  }
};
var readPid = (dir) => Number(existsSync(join(dir, "pid.txt")) ? readFileSync(join(dir, "pid.txt"), "utf8") : 0);
var pidWrittenAt = (dir) => {
  try {
    return statSync(join(dir, "pid.txt")).mtimeMs;
  } catch {
    return 0;
  }
};

// src/watch.ts
function probe(stateDir, id, now = Date.now(), check = runnerState) {
  const dir = join2(stateDir, id);
  const exitFile = join2(dir, "exit.json");
  let exit = readJson(exitFile);
  if (!exit) {
    const pid = readPid(dir);
    const state = pid ? check(pid, id, pidWrittenAt(dir)) : "no";
    if (state === "unknown")
      return;
    if (state === "yes") {
      let idleSec = 0;
      try {
        idleSec = Math.floor((now - statSync2(join2(dir, "events.jsonl")).mtimeMs) / 1000);
      } catch {}
      return { id, state: "live", idleSec };
    }
    exit = readJson(exitFile);
    if (!exit)
      return { id, state: "dead", idleSec: 0 };
  }
  if (exit.cancelled || readJson(join2(dir, "meta.json"))?.cancelled)
    return { id, state: "cancelled", idleSec: 0 };
  if (exit.code === 0 && !exit.error && !exit.timedOut)
    return { id, state: "done", exit: 0, idleSec: 0 };
  return { id, state: "failed", exit: exit.timedOut ? "timeout" : exit.code, idleSec: 0 };
}
function createWatch(staleSec) {
  const running = new Set;
  const stale = new Set;
  let beats = 0;
  return (probes, time = new Date().toTimeString().slice(0, 8)) => {
    const lines = [];
    const byId = new Map(probes.map((p) => [p.id, p]));
    for (const id of [...running]) {
      const p = byId.get(id);
      if (p?.state === "live")
        continue;
      if (p?.state === "done")
        lines.push(`NEWLY-DONE ${id} exit=0`);
      else if (p?.state === "failed")
        lines.push(`NEWLY-FAILED ${id} exit=${p.exit}`);
      else if (p?.state === "cancelled")
        lines.push(`NEWLY-CANCELLED ${id}`);
      else
        lines.push(`NEWLY-DEAD ${id} runner gone without exit.json`);
      running.delete(id);
      stale.delete(id);
    }
    const live = probes.filter((p) => p.state === "live");
    for (const p of live) {
      running.add(p.id);
      if (p.idleSec < staleSec)
        stale.delete(p.id);
      else if (!stale.has(p.id)) {
        stale.add(p.id);
        lines.push(`STALE ${p.id} no events for ${p.idleSec}s`);
      }
    }
    if (live.length)
      lines.push(`HEARTBEAT #${++beats} ${time}: ${live.length} live: ${live.map((p) => p.id).join(" ")}`);
    return { lines, done: !live.length };
  };
}
var seconds = (v, dflt) => Number(v) > 0 ? Number(v) : dflt;
async function main() {
  const interval = seconds(process.argv[2], 300);
  const tick = createWatch(seconds(process.argv[3], Math.max(480, 2 * interval)));
  const started = Date.now();
  for (;; ) {
    const ids = existsSync2(STATE_DIR) ? readdirSync(STATE_DIR).filter((n) => n.startsWith("task_")) : [];
    const probes = [];
    let unreadable = false;
    for (const id of ids) {
      const p = probe(STATE_DIR, id);
      if (p)
        probes.push(p);
      else
        unreadable = true;
    }
    if (unreadable)
      console.log(`WATCH-ERROR could not list processes, retrying in ${interval}s`);
    else {
      const { lines, done } = tick(probes);
      for (const line of lines)
        console.log(line);
      if (done) {
        console.log(`ALLDONE no live delegate tasks after ${Math.floor((Date.now() - started) / 60000)}min`);
        return;
      }
    }
    await Bun.sleep(interval * 1000);
  }
}
if (import.meta.main)
  await main();
export {
  createWatch,
  probe
};
