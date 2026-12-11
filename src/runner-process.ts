// Is the process recorded for a task still that task's runner? A live pid is not enough: the OS reuses pids,
// so a long-dead task can point at an unrelated process (which would look "running", and task_cancel would kill it).
import { spawnSync } from "node:child_process";

export type RunnerState = "yes" | "no" | "unknown";
/** Running runners as pid → task id, or undefined when the process list cannot be read. */
export type ListRunners = () => Map<number, string> | undefined;

/** Parses "<pid> <command line>" lines, keeping only delegate runners. */
export function parseRunners(output: string): Map<number, string> {
  const runners = new Map<number, string>();
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s.*\brunner\.(?:js|ts)\b.*[\\/](task_[0-9a-f]{8})(?![0-9a-f])/);
    if (m) runners.set(Number(m[1]), m[2]!);
  }
  return runners;
}

const listRunners: ListRunners = () => {
  const [bin, args] =
    process.platform === "win32"
      ? [
          "powershell",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-CimInstance Win32_Process -Filter 'CommandLine like ''%runner.%''' -ErrorAction Stop | ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.CommandLine }",
          ],
        ]
      : ["ps", ["-A", "-ww", "-o", "pid=,args="]];
  const r = spawnSync(bin as string, args as string[], { encoding: "utf8", windowsHide: true, timeout: 15000 });
  return r.status === 0 ? parseRunners(r.stdout) : undefined;
};

const exists = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Listing processes starts a shell on Windows, so the list is shared between calls.
const HIT_MS = 30_000; // a match stays good while the pid still exists
const MISS_MS = 2_000;

export function runnerChecker(list: ListRunners = listRunners, pidExists = exists, now = Date.now) {
  let snap: { at: number; runners: Map<number, string> | undefined } | undefined;
  /**
   * `since` is when the pid was recorded: a list taken before then cannot prove the runner is gone.
   * Pass Infinity to force a new list, before doing anything destructive.
   */
  return (pid: number, taskId: string, since: number): RunnerState => {
    if (!pidExists(pid)) return "no";
    const hit = snap?.runners?.get(pid) === taskId;
    if (!snap || now() - snap.at > (hit ? HIT_MS : MISS_MS) || (!hit && snap.at <= since) || since === Infinity)
      snap = { at: now(), runners: list() };
    if (!snap.runners) return "unknown";
    return snap.runners.get(pid) === taskId ? "yes" : "no";
  };
}

export const runnerState = runnerChecker();
