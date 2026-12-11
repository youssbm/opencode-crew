// The on-disk record of background tasks, shared by the MCP server and the heartbeat watcher.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const STATE_DIR = process.env.OPENCODE_DELEGATE_STATE || join(homedir(), ".claude-opencode-delegate-state");

export const readJson = (p: string) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
};

export const readPid = (dir: string) => Number(existsSync(join(dir, "pid.txt")) ? readFileSync(join(dir, "pid.txt"), "utf8") : 0);

export const pidWrittenAt = (dir: string) => {
  try {
    return statSync(join(dir, "pid.txt")).mtimeMs;
  } catch {
    return 0;
  }
};
