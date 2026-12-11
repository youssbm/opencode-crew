// Detached runner: owns one opencode run, writes everything to disk so the MCP server can restart freely.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stopSessions } from "./session.ts";

const dir = process.argv[2]!;
const specPath = join(dir, "spec.json");
const spec = JSON.parse(readFileSync(specPath, "utf8"));
// Keep the environment in memory only: scrub it from disk now that it has been read.
writeFileSync(specPath, JSON.stringify({ ...spec, env: undefined, envScrubbed: true }));
writeFileSync(join(dir, "pid.txt"), String(process.pid));
const out = openSync(join(dir, "events.jsonl"), "a");
const err = openSync(join(dir, "stderr.log"), "a");

let timedOut = false;
let finished = false;
let stopping = false;
let child: ChildProcess | undefined;
const done = (code: number | null, error?: string) => {
  if (finished) return;
  finished = true;
  writeFileSync(join(dir, "exit.json"), JSON.stringify({ code, timedOut, error, finishedAt: Date.now() }));
  process.exit(0);
};

/** Written by task_cancel. */
const cancelled = () => existsSync(join(dir, "cancel"));

/**
 * Killing the `opencode run` client is not enough: the session keeps running inside the shared opencode service
 * (and its shell commands with it). Kill the client first so it can submit nothing more, then stop the session.
 */
function stop() {
  if (stopping || finished) return;
  stopping = true;
  if (child?.pid) {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    else child.kill("SIGTERM");
  }
  const api = (args: string[]) => {
    const r = spawnSync(spec.bin, args, { cwd: spec.cwd, env: spec.env, encoding: "utf8", windowsHide: true, timeout: 10000 });
    return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  // A server started before session ids were chosen up front sends none; read it from the output instead.
  const sessionId = spec.sessionId ?? readFileSync(join(dir, "events.jsonl"), "utf8").match(/"sessionID"\s*:\s*"(ses_\w+)"/)?.[1];
  const stopped = !!sessionId && stopSessions(sessionId, api);
  done(null, stopped ? undefined : `could not confirm that opencode session ${sessionId ?? "(unknown)"} stopped`);
}

if (cancelled()) done(null);
child = spawn(spec.bin, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ["ignore", out, err], windowsHide: true });
setTimeout(() => {
  if (stopping) return;
  timedOut = true;
  stop();
}, spec.timeoutMs);
setInterval(() => cancelled() && stop(), 500);
child.on("error", (e) => done(null, `failed to start '${spec.bin}': ${e.message}`));
child.on("close", (code) => {
  if (!stopping) done(code);
});
