# opencode-crew

**Claude plans and reviews. Other models do the work, in the background.**

opencode-crew lets Claude Code hand tasks to any model in your [OpenCode](https://opencode.ai) install (Grok, Kimi,
GLM, Qwen, DeepSeek and more), run many of them at once, and get woken when they finish. It is an MCP server, two
skills, a subagent and a slash command, packaged as a Claude Code plugin.

![How opencode-crew works: Claude Code briefs an MCP server, which starts detached OpenCode runners. A heartbeat watcher reads the task folders and wakes Claude.](docs/how-it-works.png)

```text
you    ▸ have grok and kimi each add the CSV export in separate worktrees, then pick the better one

claude ▸ delegate_async(model: "grok 4.7", cwd: "../wt-grok", prompt: "<self-contained brief>")
         delegate_async(model: "kimi k3",  cwd: "../wt-kimi", prompt: "<same brief>")
       ▸ starts the heartbeat, collects each result, reads both diffs, runs the tests
```

## What you get

- **Any OpenCode model, by name.** Say "kimi k3" or "xai grok 4.7". A version you name must match exactly, and an
  ambiguous name returns candidates instead of a guess.
- **Background tasks that survive.** Each task runs in its own detached process and records itself on disk, so it
  keeps going when the MCP server restarts or the chat closes.
- **A heartbeat every 5 minutes.** Claude hears what is running, finished, failed, stuck or dead.
- **Honest change reports.** The working tree is snapshotted before and after, so edits to already-modified files
  and commits made by the agent still show up.
- **Cancel that really stops.** The run, its session and every subagent session are interrupted.
- **Enforced read-only runs.** `auto: false` offers the model only `read`, `glob`, `grep` and `skill`.

## Install

You need [Bun](https://bun.sh) 1.1 or newer and [OpenCode](https://opencode.ai) 2 or newer with at least one provider
set up (`opencode models` should list something).

In Claude Code:

```text
/plugin marketplace add youssbm/opencode-crew
/plugin install opencode-crew@opencode-crew
```

<details>
<summary>MCP server only, without the plugin</summary>

```bash
git clone https://github.com/youssbm/opencode-crew ~/.local/share/opencode-crew
claude mcp add opencode -s user -- bun ~/.local/share/opencode-crew/dist/index.js
```

`dist/` is committed, so there is no build step. The skills, subagent and command come only with the plugin.
For Claude Desktop, see [examples/claude_desktop_config.json](examples/claude_desktop_config.json) and use absolute
paths. The heartbeat needs Claude Code's Monitor tool.

</details>

## Use it

Talk to Claude normally:

- "Use grok 4.7 in opencode to add pagination to /api/users. You review it."
- "Ask kimi k3 for a second opinion on this diff, read-only."
- "Run these five research questions in the background and watch them."
- `/opencode-crew:opencode deepseek v4 flash -- write unit tests for src/date.ts`

## How a delegation works

1. Claude writes a self-contained brief. The other model cannot see your conversation.
2. The server resolves the model name, snapshots the git tree and chooses the session id up front.
3. It starts a detached runner, which runs `opencode run` and streams events to the task's folder.
4. `delegate` waits up to about 40 seconds. `delegate_async` returns a `task_id` at once.
5. Claude collects the reply, tools used, token count and changed files.
6. Claude reads the diff, runs the tests, and either accepts or sends feedback to the same session.

The server calls the `opencode` CLI, so it uses your existing providers, logins, agents, MCP servers and permission
rules. It has no API keys of its own.

## The heartbeat

![The heartbeat watcher: an example run and what Claude does with each line it prints.](docs/heartbeat.png)

The **delegate-heartbeat** skill runs `dist/watch.js` under Claude Code's Monitor tool, which wakes the session for
each line printed. Ask for "a heartbeat", or another period such as "check every 10 minutes".

```bash
bun dist/watch.js 300 600   # period and stale threshold, in seconds
```

A task counts as running only if the process holding its recorded pid is that task's own runner. Operating systems
reuse pids, so checking that the pid exists is not enough. The watcher covers every task on the machine.

## Tools

| Tool | What it does |
|---|---|
| `delegate` | Starts a task and waits up to about 40s, then hands back a `task_id` if it is still running. |
| `delegate_async` | Starts a task in the background and returns its `task_id`. |
| `task_result` | Status or final result. Waits up to `wait_s`, at most 40s per call. |
| `task_list` | The 50 newest tasks. |
| `task_cancel` | Stops a task and its whole session tree. |
| `list_models` | The models OpenCode offers, with an optional `filter`. |
| `list_sessions` | Recent OpenCode sessions, to continue one. |

`delegate` and `delegate_async` take `prompt`, `model`, `cwd`, `agent`, `files`, `session_id`, `continue`, `fork`,
`auto`, `title` and `timeout_s`. Add `#variant` to a model for a reasoning variant.

## Permissions and safety

Read this before you delegate.

- **By default a delegated model runs with `--auto`.** It can edit files and run shell commands without asking. Only
  rules set to `deny` in your OpenCode config stop it.
- **It also gets your OpenCode MCP servers**, including any that act on your accounts. A line in the brief asking it
  not to use them is an instruction, not a block.
- For reviews and questions pass `auto: false`, or set `OPENCODE_DELEGATE_AUTO=false`.
- Give parallel tasks that edit files separate `git worktree`s.
- Task folders hold your briefs and the model's output. Folders of finished tasks are deleted after 14 days. The
  runner gets an allowlisted environment, which is removed from disk once read.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `OPENCODE_BIN` | auto-detected | Path to the `opencode` executable. |
| `OPENCODE_DELEGATE_DEFAULT_MODEL` | `opencode-go/muse-spark-1.3-contributor` | Used when `model` is omitted. `""` means OpenCode's own default. |
| `OPENCODE_DELEGATE_READ_MODEL` | `opencode/muse-spark-1.3-contributor-free` | Used when `model` is omitted and `auto` is false. |
| `OPENCODE_DELEGATE_AUTO` | `true` | Default for `auto`. |
| `OPENCODE_DELEGATE_TIMEOUT` | `1800` | Seconds before a run is stopped. |
| `OPENCODE_DELEGATE_MAX_OUTPUT` | `40000` | Most response characters returned to Claude. |
| `OPENCODE_DELEGATE_CWD` | the server's cwd | Base directory for `cwd`. |
| `OPENCODE_DELEGATE_PREFERRED_PROVIDERS` | none | Provider order when several offer a model, e.g. `xai,opencode-go`. |
| `OPENCODE_DELEGATE_PASS_ENV` | none | Extra environment variables to give the runner, comma separated. |
| `OPENCODE_DELEGATE_STATE` | `~/.claude-opencode-delegate-state` | Where tasks are recorded. |

## Development

```bash
bun install
bun run check    # typecheck, tests, build
```

`dist/` is committed so installs need no build step; CI fails if it is out of date. The graphics are built from
`docs/diagrams/` with `bash docs/diagrams/render.sh`.

## Credits

opencode-crew is built on [claude-opencode-delegate](https://github.com/aashahin/claude-opencode-delegate) by
[aashahin](https://github.com/aashahin), which provides the MCP server, model-name matching, subagent and command.
This project adds durable background tasks, stopping of whole session trees, enforced read-only runs, snapshot-based
change reports and the heartbeat watcher. It starts from the original as of 23 September 2026. The original has
continued on its own since then, so look at both.

## License

[MIT](LICENSE), copyright aashahin and youssbm.
