import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";

/**
 * Snapshot of the working tree so "what did the agent change" is accurate. Comparing `git status` lines is not:
 * a file that was already modified and gets edited again keeps the same line, and a commit makes the tree look clean.
 * So each reported file carries its mtime+size, and HEAD is recorded to catch commits.
 */
export interface GitSnap {
  top: string;
  head?: string;
  files: Record<string, string>;
}

const git = (cwd: string, args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });

export function gitSnapshot(cwd: string): GitSnap | undefined {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) return undefined;
  const root = top.stdout.trim();
  const st = git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (st.status !== 0) return undefined;
  const head = git(cwd, ["rev-parse", "HEAD"]);
  const files: Record<string, string> = {};
  const entries = st.stdout.split("\0").filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const xy = entries[i]!.slice(0, 2);
    const path = entries[i]!.slice(3);
    if (xy[0] === "R" || xy[0] === "C") i++; // next entry is the rename/copy source path
    let stamp = "gone";
    try {
      const s = statSync(join(root, path));
      stamp = `${s.mtimeMs}:${s.size}`;
    } catch {}
    files[path] = `${xy}:${stamp}`;
  }
  return { top: root, head: head.status === 0 ? head.stdout.trim() : undefined, files };
}

/** Files that differ between two snapshots, including files the agent committed. */
export function gitChanges(before: GitSnap, after: GitSnap): string[] {
  const changed = new Set<string>();
  for (const [p, v] of Object.entries(after.files)) if (before.files[p] !== v) changed.add(p);
  for (const p of Object.keys(before.files)) if (!(p in after.files)) changed.add(p); // reverted, committed or deleted
  if (before.head && after.head && before.head !== after.head) {
    const d = git(after.top, ["diff", "--name-only", before.head, after.head]);
    if (d.status === 0) for (const p of d.stdout.split("\n").filter(Boolean)) changed.add(p);
  }
  return [...changed].sort();
}
