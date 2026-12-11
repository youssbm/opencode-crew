import { config } from "./config.ts";
import type { RunResult } from "./opencode.ts";

export interface DelegateInput {
  prompt: string;
  model?: string;
  cwd?: string;
  agent?: string;
  files?: string[];
  session_id?: string;
  continue?: boolean;
  fork?: boolean;
  auto?: boolean;
  title?: string;
  timeout_s?: number;
}

export interface DelegateOutcome {
  model?: string;
  cwd: string;
  result: RunResult;
  changedFiles?: string[];
  /** false when cwd is not a git repository (so "no changes" can't be claimed). */
  gitRepo?: boolean;
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n\n…[truncated ${s.length - max} chars — continue the session to ask for the rest]`;
}

export function formatOutcome(o: DelegateOutcome): string {
  const r = o.result;
  const lines = [
    `status: ${r.ok ? "ok" : "error"}`,
    `model: ${o.model ?? "(opencode default)"}`,
    `session_id: ${r.sessionId ?? "(none)"}`,
    `cwd: ${o.cwd}`,
    `duration: ${(r.durationMs / 1000).toFixed(1)}s, steps: ${r.steps}, tokens in/out: ${r.tokens.input + r.tokens.cacheRead}/${r.tokens.output}${r.cost ? `, cost: $${r.cost.toFixed(4)}` : ""}`,
  ];
  if (r.error) lines.push(`error: ${r.error}`);
  if (r.toolCalls.length) {
    const counts = new Map<string, number>();
    for (const t of r.toolCalls) counts.set(t.tool, (counts.get(t.tool) ?? 0) + 1);
    lines.push(`tools used: ${[...counts].map(([k, v]) => `${k}×${v}`).join(", ")}`);
  }
  if (o.changedFiles) {
    lines.push(
      o.changedFiles.length
        ? `git changes:\n${o.changedFiles.map((f) => `  ${f}`).join("\n")}`
        : "git changes: none (tracked and untracked files, commits included; git-ignored files are not tracked)",
    );
  } else {
    lines.push("git changes: unknown (cwd is not a git repository; check the output files yourself)");
  }
  lines.push("", "--- response ---", truncate(r.text || "(no text output)", config.maxOutputChars));
  return lines.join("\n");
}
