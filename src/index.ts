#!/usr/bin/env bun
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolve } from "node:path";
import { z } from "zod";
import { config } from "./config.ts";
import { formatOutcome } from "./delegate.ts";
import { listModels } from "./models.ts";
import { execText } from "./opencode.ts";
import { cancelDurable, listViews, startDurable, view, waitView, type View } from "./durable.ts";
import pkg from "../package.json" with { type: "json" };

const server = new McpServer({ name: "opencode-crew", version: pkg.version });

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], isError });

const delegateShape = {
  prompt: z
    .string()
    .min(1)
    .describe(
      "Complete, self-contained task for the opencode model. It cannot see this conversation: include goal, relevant files/paths, constraints, and acceptance criteria.",
    ),
  model: z
    .string()
    .optional()
    .describe(
      `opencode model: exact 'provider/model' id (e.g. 'xai/grok-4.7') or a loose name ('grok 4.7', 'kimi k3'). Append '#variant' for a reasoning variant. Omit to use the default: ${config.defaultModel ?? "opencode's default"} for normal tasks, ${config.readModel ?? config.defaultModel ?? "opencode's default"} when auto is false.`,
    ),
  cwd: z.string().optional().describe("Working directory for the task (absolute, or relative to the server's cwd). Defaults to the current project."),
  agent: z.string().optional().describe("opencode agent to use (e.g. 'build', 'plan', or a custom agent)."),
  files: z.array(z.string()).optional().describe("Files to attach to the message."),
  session_id: z.string().optional().describe("Continue an existing opencode session (returned by a previous call) for follow-ups."),
  continue: z.boolean().optional().describe("Continue the most recent opencode session in cwd."),
  fork: z.boolean().optional().describe("Fork the session given by session_id/continue instead of appending to it."),
  auto: z
    .boolean()
    .optional()
    .describe(`Default: ${config.auto}, which lets the model edit and run commands, auto-approving anything not explicitly denied. Set false for an enforced read-only run (reviews, questions): the model gets only read, glob, grep and skill, with no edits, shell, web, subagents or MCP tools. Without a model, false also selects the read model.`),
  title: z.string().optional().describe("Session title shown in opencode."),
  timeout_s: z.number().int().positive().optional().describe(`Kill the run after this many seconds. Default: ${config.timeoutSec}.`),
};

server.registerTool(
  "list_models",
  {
    title: "List opencode models",
    description: "List the models available in the local opencode install, as 'provider/model' ids.",
    inputSchema: {
      filter: z.string().optional().describe("Case-insensitive substring filter, e.g. 'grok' or 'opencode-go/'."),
      refresh: z.boolean().optional().describe("Bypass the 5 minute cache."),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ filter, refresh }) => {
    try {
      let models = await listModels(refresh);
      if (filter) models = models.filter((m) => m.toLowerCase().includes(filter.toLowerCase()));
      return text(models.length ? models.join("\n") : "(no models match)");
    } catch (e) {
      return text(String(e instanceof Error ? e.message : e), true);
    }
  },
);

server.registerTool(
  "delegate",
  {
    title: "Delegate a task to an opencode model",
    description:
      "Run a task with another model through opencode (`opencode run`) and wait up to ~40s for it. If it finishes in time you get the result; if not you get a task_id and it keeps running in the background (collect it with task_result). The model works in `cwd` with opencode's own tools (read/edit/shell), so it can implement code, not just answer. Returns its final response, session_id (for follow-ups), token usage and git changes. You remain the orchestrator: review its changes afterwards. For long tasks or running several models in parallel, use delegate_async.",
    inputSchema: delegateShape,
  },
  async (input) => {
    // Hosts cut a tool call off at ~60s, so a truly blocking call can never survive long runs. Run it as a durable
    // task, wait up to ~40s, and if it is still going hand back the task_id instead of failing.
    try {
      const id = await startDurable(input);
      const v = await waitView(id, 40);
      if (v && v.status !== "running") return text(formatOutcome(v.outcome!), v.status !== "done");
      return text(
        `still running after 40s (not an error): ${id}\nIt keeps running in the background. Poll with task_result task_id="${id}" (wait_s<=40) until it finishes.`,
      );
    } catch (e) {
      return text(String(e instanceof Error ? e.message : e), true);
    }
  },
);

function taskSummary(t: View): string {
  const secs = (((t.finishedAt ?? Date.now()) - t.meta.startedAt) / 1000).toFixed(0);
  const model = t.outcome?.model ?? t.meta.input.model ?? "(default)";
  return `${t.meta.id}  ${t.status.padEnd(9)} ${secs}s  ${model}  ${t.meta.input.title ?? t.meta.input.prompt.slice(0, 60).replace(/\s+/g, " ")}`;
}

server.registerTool(
  "delegate_async",
  {
    title: "Start an opencode task in the background",
    description:
      "Same as delegate, but returns a task_id immediately while the opencode model works in the background. Use for long tasks or to run several models in parallel; then call task_result to collect output. Parallel tasks editing the same directory can conflict — give each its own cwd/worktree or non-overlapping files.",
    inputSchema: delegateShape,
  },
  async (input) => {
    try {
      const id = await startDurable(input);
      return text(`started ${id} (durable: survives MCP server restarts)\nCall task_result with task_id="${id}" and wait_s<=40 to poll.`);
    } catch (e) {
      return text(String(e instanceof Error ? e.message : e), true);
    }
  },
);

server.registerTool(
  "task_result",
  {
    title: "Get a background opencode task's result",
    description: "Return the status/result of a delegate_async task, optionally waiting up to wait_s seconds for it to finish.",
    inputSchema: {
      task_id: z.string(),
      wait_s: z.number().int().min(0).max(3600).optional().describe("Seconds to wait for completion before returning (default 0)."),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ task_id, wait_s }) => {
    const t = await waitView(task_id, wait_s ?? 0);
    if (!t) return text(`unknown task_id '${task_id}'`, true);
    if (t.status === "running") return text(`${taskSummary(t)}\nstill running — poll again (wait_s is capped at 40s per call).`);
    return text(`task: ${t.meta.id} (${t.status})\n${formatOutcome(t.outcome!)}`, t.status !== "done");
  },
);

server.registerTool(
  "task_list",
  {
    title: "List background opencode tasks",
    description: "List delegate_async tasks started by this server with their status.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    const all = listViews();
    return text(all.length ? all.map(taskSummary).join("\n") : "(no tasks)");
  },
);

server.registerTool(
  "task_cancel",
  {
    title: "Cancel a background opencode task",
    description: "Stop a running delegate_async task.",
    inputSchema: { task_id: z.string() },
  },
  async ({ task_id }) => {
    const t = view(task_id);
    if (!t) return text(`unknown task_id '${task_id}'`, true);
    if (t.status !== "running") return text(`${task_id} already ${t.status}`);
    return text(await cancelDurable(task_id));
  },
);

server.registerTool(
  "list_sessions",
  {
    title: "List opencode sessions",
    description: "List recent opencode sessions for a project directory (to find a session_id to continue).",
    inputSchema: {
      cwd: z.string().optional().describe("Project directory. Defaults to the current project."),
      limit: z.number().int().positive().max(100).optional().describe("Max sessions (default 20)."),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ cwd, limit }) => {
    const dir = resolve(config.defaultCwd, cwd ?? ".");
    const r = await execText(["session", "list", "-n", String(limit ?? 20)], dir);
    if (r.code !== 0) return text(r.stderr.trim() || `exit ${r.code}`, true);
    return text(r.stdout.trim() || "(no sessions)");
  },
);

await server.connect(new StdioServerTransport());
