#!/usr/bin/env bun
// Heartbeat watcher: bun dist/watch.js [interval_seconds=300] [stale_seconds]
// Prints one line per event while background tasks are running and exits once none are.
// Run under Claude Code's Monitor tool, each line wakes the session.
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { runnerState, type RunnerState } from "./runner-process.ts";
import { pidWrittenAt, readJson, readPid, STATE_DIR } from "./state.ts";

export interface Probe {
  id: string;
  state: "live" | "done" | "failed" | "cancelled" | "dead";
  /** Exit code, or "timeout", of a failed task. */
  exit?: number | string | null;
  /** Seconds since the task last wrote an event. */
  idleSec: number;
}

/** What one task folder says now, or undefined when the process list cannot be read. */
export function probe(
  stateDir: string,
  id: string,
  now = Date.now(),
  check: (pid: number, id: string, since: number) => RunnerState = runnerState,
): Probe | undefined {
  const dir = join(stateDir, id);
  const exitFile = join(dir, "exit.json");
  let exit = readJson(exitFile);
  if (!exit) {
    const pid = readPid(dir);
    const state = pid ? check(pid, id, pidWrittenAt(dir)) : "no";
    if (state === "unknown") return undefined;
    if (state === "yes") {
      let idleSec = 0;
      try {
        idleSec = Math.floor((now - statSync(join(dir, "events.jsonl")).mtimeMs) / 1000);
      } catch {}
      return { id, state: "live", idleSec };
    }
    exit = readJson(exitFile); // a runner writes exit.json before it exits, possibly while we were looking
    if (!exit) return { id, state: "dead", idleSec: 0 };
  }
  if (exit.cancelled || readJson(join(dir, "meta.json"))?.cancelled) return { id, state: "cancelled", idleSec: 0 };
  if (exit.code === 0 && !exit.error && !exit.timedOut) return { id, state: "done", exit: 0, idleSec: 0 };
  return { id, state: "failed", exit: exit.timedOut ? "timeout" : exit.code, idleSec: 0 };
}

/** Turns successive probes into the lines to print. Only tasks seen running are reported when they end. */
export function createWatch(staleSec: number) {
  const running = new Set<string>();
  const stale = new Set<string>();
  let beats = 0;
  return (probes: Probe[], time = new Date().toTimeString().slice(0, 8)) => {
    const lines: string[] = [];
    const byId = new Map(probes.map((p) => [p.id, p]));
    for (const id of [...running]) {
      const p = byId.get(id);
      if (p?.state === "live") continue;
      if (p?.state === "done") lines.push(`NEWLY-DONE ${id} exit=0`);
      else if (p?.state === "failed") lines.push(`NEWLY-FAILED ${id} exit=${p.exit}`);
      else if (p?.state === "cancelled") lines.push(`NEWLY-CANCELLED ${id}`);
      else lines.push(`NEWLY-DEAD ${id} runner gone without exit.json`);
      running.delete(id);
      stale.delete(id);
    }
    const live = probes.filter((p) => p.state === "live");
    for (const p of live) {
      running.add(p.id);
      if (p.idleSec < staleSec) stale.delete(p.id);
      else if (!stale.has(p.id)) {
        stale.add(p.id);
        lines.push(`STALE ${p.id} no events for ${p.idleSec}s`);
      }
    }
    if (live.length) lines.push(`HEARTBEAT #${++beats} ${time}: ${live.length} live: ${live.map((p) => p.id).join(" ")}`);
    return { lines, done: !live.length };
  };
}

const seconds = (v: string | undefined, dflt: number) => (Number(v) > 0 ? Number(v) : dflt);

async function main() {
  const interval = seconds(process.argv[2], 300);
  const tick = createWatch(seconds(process.argv[3], Math.max(480, 2 * interval)));
  const started = Date.now();
  for (;;) {
    const ids = existsSync(STATE_DIR) ? readdirSync(STATE_DIR).filter((n) => n.startsWith("task_")) : [];
    const probes: Probe[] = [];
    let unreadable = false;
    for (const id of ids) {
      const p = probe(STATE_DIR, id);
      if (p) probes.push(p);
      else unreadable = true;
    }
    // A failed process query says nothing about the tasks: report it and try again.
    if (unreadable) console.log(`WATCH-ERROR could not list processes, retrying in ${interval}s`);
    else {
      const { lines, done } = tick(probes);
      for (const line of lines) console.log(line);
      if (done) {
        console.log(`ALLDONE no live delegate tasks after ${Math.floor((Date.now() - started) / 60000)}min`);
        return;
      }
    }
    await Bun.sleep(interval * 1000);
  }
}

if (import.meta.main) await main();
