---
name: opencode-delegate
description: Delegate coding, research or analysis work to another model through OpenCode (Grok, Kimi, GLM, Qwen, DeepSeek, MiMo, GPT, anything `opencode models` lists) while Claude stays the orchestrator. Use when the user says things like "use grok 4.7 in opencode to implement X", "ask kimi via opencode", "delegate this to glm", "get a second opinion from deepseek", "run these in the background with other models", or asks to compare several OpenCode models, including from subagents and workflows.
---

# Delegating to OpenCode models

The MCP server runs each task with `opencode run` in the user's project. The delegated model has its own tools
(read, edit, shell, web, subagents), so it can implement and research, not just answer. **You stay the
orchestrator**: you write the brief, choose the model, and verify what comes back.

In a plugin install the tools are named `mcp__plugin_opencode-crew_opencode__*`. With a manual install they are
`mcp__<server name you chose>__*`. If they are deferred, load them with `ToolSearch` first.

## Tools

| Tool | Use |
|---|---|
| `delegate` | Starts a task and waits up to about 40s. Done in time: you get the result. Otherwise you get a `task_id` and it keeps running (not an error). |
| `delegate_async` | Starts in the background and returns a `task_id` at once. Use for anything long or parallel. |
| `task_result` (`task_id`, `wait_s`) | Status, or the final result. Each call waits at most 40s. |
| `task_list` | The 50 newest tasks and their status, including after a server restart. |
| `task_cancel` | Stops the run, its session and every subagent session under it. |
| `list_models` (`filter?`) | Find an exact `provider/model` id. |
| `list_sessions` (`cwd?`) | Find a `session_id` to continue. |

## Arguments (`delegate` and `delegate_async`)

- `prompt` (required): a complete, self-contained brief. The model cannot see this conversation.
- `cwd`: **always pass an absolute path.** Without it the server uses the directory of the process that launched
  it, which for a desktop app is not your project folder. The folder must exist.
- `model`: an exact `provider/model` id or a loose name (`"kimi k3"`). Add `#variant` for a reasoning variant.
  Omit it to use the default (see **Picking the model**).
- `auto` (default true): the model may edit and run commands, auto-approving anything not explicitly denied.
  `auto: false` is an enforced read-only run: only `read`, `glob`, `grep` and `skill`, with no edits, shell, web,
  subagents or MCP tools. Use it for reviews and questions about local files.
- `agent`, `files`: an opencode agent (`build`, `plan`, custom) and files to attach.
- `session_id`, `continue`, `fork`: follow up in an earlier session, or branch from it.
- `title`, `timeout_s`: session title, and a hard limit in seconds. Set `timeout_s` for long jobs.

## Picking the model

- **If the user names no model, omit `model`.** The server then uses the configured default: DeepSeek V4.1 Flash with
  max reasoning (`opencode-go/deepseek-v4.1-flash#max`) on OpenCode Go, unless the user changed
  `OPENCODE_DELEGATE_DEFAULT_MODEL`. This applies to every delegate and `opencode-worker` subagent.
- Pass what the user said: `"grok 4.7"`, `"kimi k3"`, `"xai grok 4.7"`. The server matches loose names. A version
  must match exactly (`v4` is not `v4.1`). When several providers offer a model, the model maker's own provider
  wins over resellers, unless the name includes a provider.
- An ambiguous name returns the candidates. Pick one, and ask the user only if their intent is unclear.

## Writing the brief

1. **Goal**: what to produce and why.
2. **Context**: files, paths, patterns to follow, how to build and test.
3. **Constraints**: what not to touch, the style to follow, no commits unless wanted.
4. **Done when**: acceptance criteria, and the absolute path of any output file.
5. **Report**: a short summary of what it did and what is left.

## Background tasks

Each task runs in a detached runner process and writes its state to
`~/.claude-opencode-delegate-state/<task_id>/`, so it survives MCP server restarts, closed chats and tool
timeouts. A new session can collect it with only the `task_id`.

- `exit.json` appears only when the run ends. `events.jsonl` is the live stream (`step_start`, `tool_use`, `text`,
  `step_finish`). A `tool_use` line appears when that call ends, so a quiet file during a long build is not a hang.
- To be woken while tasks run, use the **delegate-heartbeat** skill.
- Finished task folders older than 14 days are deleted automatically.

## Parallel work

- Call `delegate_async` once per task, all in one message. The server sets no concurrency limit; the real limits
  are the provider's rate limits, cost and your machine. Start with 5 to 10.
- **Give each agent its own `cwd`**, git worktree or non-overlapping files. Agents sharing a folder can overwrite
  each other.
- To compare models, give the same brief to 2 or 3 of them in separate worktrees, then diff the results.
- The `opencode-worker` agent wraps this loop for subagents and workflows.

## Review, don't trust

The result reports status, `session_id`, tokens, tools used and **git changes** (files changed since the run
started, commits included; git-ignored files are not tracked).

1. Read the diff for the listed files and the files it wrote.
2. Run the tests or build yourself.
3. To fix something, continue the same session with `session_id` and precise feedback, or fix it yourself.
4. Spot-check headline claims in research reports against their sources.
5. Tell the user which model did what, and your verdict.

## What a delegate can reach

- **Skills**: opencode agents have their own `skill` tool and discover skills in `~/.claude/skills`,
  `~/.agents/skills` and `~/.config/opencode/skills`. Say "load the skill named X and follow it". For a skill
  elsewhere, attach its `SKILL.md` with `files`. Skills that need Claude-only tools will not work there.
- **MCP servers**: a delegate gets every MCP server configured in opencode, and with `auto` it can use them without
  asking, including ones that act on your accounts. Unless the task needs one, write in the brief which tools it must
  not use, and check afterwards. A brief is an instruction, not a block; `auto: false` does block all MCP tools.
- **Environment**: the runner gets only an allowlisted part of the server's environment. Pass other variables, such
  as a provider key, by naming them in `OPENCODE_DELEGATE_PASS_ENV`.
