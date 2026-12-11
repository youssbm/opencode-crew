import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gitChanges, gitSnapshot, type GitSnap } from "./gitsnap.ts";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.ts";
import { resolveModelOrThrow } from "./models.ts";
import { buildArgs, EventCollector, execText, type RunResult } from "./opencode.ts";
import type { DelegateInput, DelegateOutcome } from "./delegate.ts";
import { prepareSession, setAccess, stopSessions } from "./session.ts";
import { runnerState } from "./runner-process.ts";
import { pidWrittenAt, readJson, readPid, STATE_DIR } from "./state.ts";

// dist/index.js sits next to dist/runner.js; src/durable.ts sits next to src/runner.ts.
const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = existsSync(join(HERE, "runner.js")) ? join(HERE, "runner.js") : join(HERE, "runner.ts");

export type Status = "running" | "done" | "error" | "cancelled";
export interface Meta {
  id: string;
  input: DelegateInput;
  model?: string;
  cwd: string;
  startedAt: number;
  sessionId?: string;
  before?: GitSnap;
  cancelled?: boolean;
}
export interface View {
  meta: Meta;
  status: Status;
  finishedAt?: number;
  outcome?: DelegateOutcome;
}

const dirOf = (id: string) => join(STATE_DIR, id);
const READ_ONLY_NOTE =
  "This run is read-only, whatever earlier messages did: you cannot edit files or run commands. If the task needs that, say so and stop instead of looking for another way.";

// Only what opencode needs to find its config, service and temp dirs. The full server environment must not be
// written to disk (it can hold tokens). Add more names with OPENCODE_DELEGATE_PASS_ENV=NAME1,NAME2.
const ENV_ALLOW = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|OS|USERNAME|USERDOMAIN|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(\(X86\))?|TEMP|TMP|TMPDIR|LANG|LC_ALL|TERM|SHELL|XDG_[A-Z_]+|OPENCODE_[A-Z_]+|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i;
export function runnerEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const extra = new Set((env.OPENCODE_DELEGATE_PASS_ENV ?? "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && (ENV_ALLOW.test(k) || extra.has(k.toUpperCase()))) out[k] = v;
  return out;
}

const PRUNE_AFTER_MS = 14 * 24 * 3600 * 1000;
function pruneOld() {
  try {
    for (const name of readdirSync(STATE_DIR)) {
      const dir = join(STATE_DIR, name);
      const exit = readJson(join(dir, "exit.json"));
      if (exit?.finishedAt && Date.now() - exit.finishedAt > PRUNE_AFTER_MS) rmSync(dir, { recursive: true, force: true });
    }
  } catch {}
}

function launchDetached(dir: string) {
  if (process.platform === "win32") {
    // WMI-created processes are parented outside this server's process tree/job, so they survive server restarts.
    const q = (s: string) => `"${s}"`;
    const cmd = [process.execPath, RUNNER, dir].map(q).join(" ").replace(/'/g, "''");
    const cwd = dir.replace(/'/g, "''");
    const ps = `$si=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}; $r=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${cmd}';CurrentDirectory='${cwd}';ProcessStartupInformation=$si}; if($r.ReturnValue -ne 0){exit 1}`;
    const r = spawnSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new Error(`failed to launch detached runner: ${r.stderr || r.stdout}`);
  } else {
    spawn(process.execPath, [RUNNER, dir], { detached: true, stdio: "ignore" }).unref();
  }
}

export async function startDurable(input: DelegateInput): Promise<string> {
  const cwd = resolve(config.defaultCwd, input.cwd ?? ".");
  if (!existsSync(cwd)) throw new Error(`cwd does not exist: ${cwd}`);
  const auto = input.auto ?? config.auto;
  const query = input.model ?? (auto ? config.defaultModel : (config.readModel ?? config.defaultModel));
  const model = query ? await resolveModelOrThrow(query) : undefined;
  const files = input.files?.map((f) => (isAbsolute(f) ? f : resolve(cwd, f)));
  const run = (args: string[]) => execText(args, cwd);
  const sessionId = await prepareSession(input, run);
  await setAccess(sessionId, { readOnly: !auto, resumed: !!(input.session_id || input.continue), cwd, title: input.title }, run);
  const id = `task_${randomUUID().slice(0, 8)}`;
  const dir = dirOf(id);
  mkdirSync(dir, { recursive: true });
  pruneOld();
  const meta: Meta = { id, input, model, cwd, sessionId, startedAt: Date.now(), before: gitSnapshot(cwd) };
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
  const args = buildArgs({
    prompt: auto ? input.prompt : `${READ_ONLY_NOTE}\n\n${input.prompt}`,
    model,
    cwd,
    agent: input.agent,
    files,
    // Resolved by prepareSession (including continue and fork), so the id is known before the run prints anything.
    sessionId,
    auto,
    title: input.title,
  });
  writeFileSync(
    join(dir, "spec.json"),
    JSON.stringify({ bin: config.bin, args, cwd, sessionId, env: runnerEnv(), timeoutMs: (input.timeout_s ?? config.timeoutSec) * 1000 }),
  );
  launchDetached(dir);
  return id;
}

export function view(id: string): View | undefined {
  const dir = dirOf(id);
  const meta: Meta | undefined = readJson(join(dir, "meta.json"));
  if (!meta) return undefined;
  let exit = readJson(join(dir, "exit.json"));
  let gone = false;
  if (!exit) {
    const pid = readPid(dir);
    // "unknown" (the process list could not be read) is not evidence that the runner died.
    gone = pid ? runnerState(pid, id, pidWrittenAt(dir)) === "no" : Date.now() - meta.startedAt > 30000;
    // Read again: a runner writes exit.json before it exits, possibly while we were looking for it.
    if (gone) exit = readJson(join(dir, "exit.json"));
  }
  let status: Status = "running";
  let died: string | undefined;
  if (exit) status = meta.cancelled ? "cancelled" : "done";
  else if (gone) {
    status = meta.cancelled ? "cancelled" : "error";
    died = "runner process died without writing an exit record";
  }
  if (status === "running") return { meta, status };

  const c = new EventCollector();
  let events = "";
  try {
    events = readFileSync(join(dir, "events.jsonl"), "utf8");
  } catch {}
  for (const l of events.split("\n")) c.push(l);
  let stderr = "";
  try {
    stderr = readFileSync(join(dir, "stderr.log"), "utf8").slice(-8000);
  } catch {}
  const errors = [...c.errors];
  if (exit?.error) errors.push(exit.error);
  if (exit?.timedOut) errors.push(`timed out after ${meta.input.timeout_s ?? config.timeoutSec}s`);
  if (meta.cancelled) errors.push("cancelled");
  if (died) errors.push(died);
  if (exit?.code && !errors.length) errors.push(stderr.trim().split("\n").slice(-5).join("\n") || `exit code ${exit.code}`);
  const finishedAt = exit?.finishedAt ?? Date.now();
  const result: RunResult = {
    ok: exit?.code === 0 && !errors.length,
    sessionId: c.sessionId ?? meta.sessionId,
    text: c.text,
    toolCalls: c.toolCalls,
    tokens: c.tokens,
    cost: c.cost,
    steps: c.steps,
    error: errors.join("; ") || undefined,
    exitCode: exit?.code ?? null,
    timedOut: !!exit?.timedOut,
    durationMs: finishedAt - meta.startedAt,
  };
  if (!result.ok && status === "done") status = "error";
  // Computed once at first collection and cached, so later edits to the folder don't leak into the report.
  let changedFiles: string[] | undefined = readJson(join(dir, "changes.json"));
  const before = meta.before && !Array.isArray(meta.before) ? meta.before : undefined; // old tasks stored a string[]
  if (!changedFiles && before) {
    const after = gitSnapshot(meta.cwd);
    if (after) {
      changedFiles = gitChanges(before, after);
      writeFileSync(join(dir, "changes.json"), JSON.stringify(changedFiles));
    }
  }
  return { meta, status, finishedAt, outcome: { model: meta.model, cwd: meta.cwd, result, changedFiles, gitRepo: !!before } };
}

export function listViews(): View[] {
  if (!existsSync(STATE_DIR)) return [];
  return readdirSync(STATE_DIR)
    .map(view)
    .filter((v): v is View => !!v)
    .sort((a, b) => b.meta.startedAt - a.meta.startedAt)
    .slice(0, 50);
}

export async function waitView(id: string, waitSec: number): Promise<View | undefined> {
  const end = Date.now() + Math.min(waitSec, 40) * 1000; // stay under host tool-call timeouts
  let v = view(id);
  while (v && v.status === "running" && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 2000));
    v = view(id);
  }
  return v;
}

/**
 * Cancel = leave a marker for the runner, which kills the opencode client and then stops the session and its
 * subagents (the shell commands they started live under the shared background service). If the runner is gone,
 * do the same from here and write exit.json so watchers end.
 */
export async function cancelDurable(id: string): Promise<string> {
  const dir = dirOf(id);
  const meta: Meta | undefined = readJson(join(dir, "meta.json"));
  if (!meta) return `unknown task_id '${id}'`;
  writeFileSync(join(dir, "meta.json"), JSON.stringify({ ...meta, cancelled: true }));
  writeFileSync(join(dir, "cancel"), "");
  const exited = () => existsSync(join(dir, "exit.json"));
  for (let i = 0; i < 80 && !exited(); i++) await new Promise((r) => setTimeout(r, 500));

  let error: string | undefined = readJson(join(dir, "exit.json"))?.error;
  if (!exited()) {
    const pid = readPid(dir);
    // Kill only what is verifiably this task's runner: the pid may belong to another program by now.
    const runner = pid ? runnerState(pid, id, Infinity) : "no";
    if (runner === "yes") {
      if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
      else
        try {
          process.kill(pid, "SIGTERM");
        } catch {}
    }
    const api = (args: string[]) => {
      const r = spawnSync(config.bin, args, { cwd: meta.cwd, encoding: "utf8", windowsHide: true, timeout: 10000 });
      return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    };
    if (!meta.sessionId || !stopSessions(meta.sessionId, api)) error = `could not confirm that opencode session ${meta.sessionId ?? "(unknown)"} stopped`;
    if (runner === "unknown") error = [error, `could not check process ${pid}, so it was not killed`].filter(Boolean).join("; ");
    writeFileSync(join(dir, "exit.json"), JSON.stringify({ code: null, cancelled: true, timedOut: false, error, finishedAt: Date.now() }));
  }
  return error ? `${id} cancelled, but ${error}` : `${id} cancelled (session and subagents stopped)`;
}
