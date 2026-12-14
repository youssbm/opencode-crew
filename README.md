<div align="center">

# opencode-crew

**Claude plans and reviews. Other models do the work, in the background.**

[![CI](https://github.com/youssbm/opencode-crew/actions/workflows/ci.yml/badge.svg)](https://github.com/youssbm/opencode-crew/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[**Install**](#install) · [**Use it**](#use-it) · [**How it works**](#how-it-works) · [**Safety**](#safety) · [**Reference**](#reference)

</div>

Hand tasks from Claude Code to any model in your [OpenCode](https://opencode.ai) setup: Grok, Kimi, GLM, Qwen,
DeepSeek and more. Run several at once, keep chatting, and get woken when they finish.

![Claude Code briefs the opencode-crew MCP server, which starts background OpenCode runners. A heartbeat watcher wakes Claude as they finish.](docs/how-it-works.png)

## Install

**You need** [Bun](https://bun.sh) 1.1+ and [OpenCode](https://opencode.ai) 2+ with a provider set up
(`opencode models` should print a list). The [default model](#default-model) runs on OpenCode Go.

Pick **one** of the two ways:

| | [Plugin](#option-1-plugin) | [MCP server + skills](#option-2-mcp-server--skills) |
|---|:---:|:---:|
| Delegate tools and background tasks | ✅ | ✅ |
| Delegation and heartbeat skills | ✅ | ✅ |
| `opencode-worker` subagent and slash command | ✅ | ➖ |
| Setup | 2 commands | 3 steps |

### Option 1: Plugin

Run these inside Claude Code:

```text
/plugin marketplace add youssbm/opencode-crew
```

```text
/plugin install opencode-crew@opencode-crew
```

Restart Claude Code. That's it.

### Option 2: MCP server + skills

These commands work in bash, zsh and PowerShell unless marked.

**1. Download**

```bash
git clone https://github.com/youssbm/opencode-crew "$HOME/.local/share/opencode-crew"
```

**2. Add the MCP server**

```bash
claude mcp add opencode -s user -- bun "$HOME/.local/share/opencode-crew/dist/index.js"
```

**3. Copy the skills** (this replaces skills with the same names)

macOS and Linux:

```bash
mkdir -p ~/.claude/skills && cp -r ~/.local/share/opencode-crew/skills/* ~/.claude/skills/
```

Windows PowerShell:

```powershell
New-Item -ItemType Directory -Force "$HOME/.claude/skills"
Copy-Item -Recurse -Force "$HOME/.local/share/opencode-crew/skills/*" "$HOME/.claude/skills/"
```

Restart Claude Code. There is no build step.

> Keep the clone in that folder: the heartbeat skill looks for its watcher there.

### Check it worked

Ask Claude: **"List my OpenCode models."** If you see your models, you're ready.

### Default model

When you name no model, Claude delegates to **DeepSeek V4.1 Flash with max reasoning**
(`opencode-go/deepseek-v4.1-flash#max`). To use it:

1. Subscribe to [OpenCode Go](https://opencode.ai/docs/console/go/) ($10 a month). Run `/connect` in OpenCode and
   select OpenCode.
2. In the OpenCode Console, open **Settings › Privacy** and select **Global** under Regions. DeepSeek needs this.

In December 2026, the $10 plan includes $100 of DeepSeek V4.1 Flash usage a month. You can use 20% of it in 5 hours
and 50% of it in a week. [Check the current limits](https://opencode.ai/docs/console/go/).

**No OpenCode Go?** Set your own defaults in `~/.claude/settings.json`, with ids from `opencode models`:

```json
{
  "env": {
    "OPENCODE_DELEGATE_DEFAULT_MODEL": "provider/model",
    "OPENCODE_DELEGATE_READ_MODEL": "provider/model"
  }
}
```

<details>
<summary><b>Update or remove</b></summary>

**Plugin**

```bash
claude plugin marketplace update opencode-crew
claude plugin update opencode-crew@opencode-crew
```

```bash
claude plugin uninstall opencode-crew@opencode-crew
```

**MCP server + skills:** to update, run `git -C "$HOME/.local/share/opencode-crew" pull`, then copy the skills again.
To remove, run `claude mcp remove opencode -s user`, then delete the clone and the `opencode-delegate` and
`delegate-heartbeat` folders in `~/.claude/skills`.

</details>

<details>
<summary><b>Claude Desktop and other MCP clients</b></summary>

Clone the repo (step 1), then add the server to your client's config. Use absolute paths, because desktop apps don't
load your shell `PATH`.

```json
{
  "mcpServers": {
    "opencode": {
      "command": "/home/YOU/.bun/bin/bun",
      "args": ["/home/YOU/.local/share/opencode-crew/dist/index.js"],
      "env": { "OPENCODE_DELEGATE_CWD": "/home/YOU/projects/my-app" }
    }
  }
}
```

A [fuller example](examples/claude_desktop_config.json) is included. The heartbeat needs Claude Code.

</details>

## Use it

Just talk to Claude:

| You want | Say |
|---|---|
| One task | "Use Grok 4.7 in OpenCode to add pagination to /api/users. You review it." |
| A second opinion | "Ask Kimi K3 to review this diff, read-only." |
| A comparison | "Have GLM and Qwen both write the parser in separate worktrees. Pick the better one." |
| Many in the background | "Run these five research questions in the background and watch them." |
| A different heartbeat | "Check on them every 10 minutes." |

With the plugin there is also a slash command: `/opencode-crew:opencode kimi k3 -- write tests for src/date.ts`

## How it works

1. **Brief.** Claude writes a self-contained task and picks the model by name.
2. **Run.** The server starts a separate background process that runs `opencode run`.
3. **Collect.** Claude gets the reply, the tools used, the token count and the files changed.
4. **Review.** Claude reads the diff, runs the tests, then accepts or sends feedback to the same session.

It uses your own OpenCode providers and logins. There are no extra API keys.

**Tasks survive** server restarts and closed chats, because each one records itself on disk. **Cancel stops
everything**, including subagents the model started.

### The heartbeat

Every 5 minutes, Claude hears what is running, finished, failed or stuck. The watch ends when nothing is left.

![An example heartbeat run, and what Claude does with each line it prints.](docs/heartbeat.png)

## Safety

> [!WARNING]
> By default a delegated model can **edit files and run commands without asking**. Only rules set to `deny` in your
> OpenCode config stop it.

- **For reviews and questions, ask for read-only.** The model then gets only `read`, `glob`, `grep` and `skill`.
- **Your code goes to the model provider.** The brief and the files the model reads are sent to it. For the default
  model, that is DeepSeek through OpenCode Go.
- **Models can use your OpenCode MCP servers**, including ones that act on your accounts. Telling a model not to is
  an instruction, not a block.
- **Parallel tasks that edit files** each need their own `git worktree`.

## Reference

<details>
<summary><b>Tools</b></summary>

| Tool | What it does |
|---|---|
| `delegate` | Starts a task and waits up to about 40s, then returns a `task_id` if it is still running. |
| `delegate_async` | Starts a task in the background and returns its `task_id`. |
| `task_result` | Status or final result. Waits up to `wait_s`, at most 40s per call. |
| `task_list` | The 50 newest tasks. |
| `task_cancel` | Stops a task and its whole session tree. |
| `list_models` | The models OpenCode offers, with an optional `filter`. |
| `list_sessions` | Recent OpenCode sessions, to continue one. |

`delegate` and `delegate_async` take `prompt`, `model`, `cwd`, `agent`, `files`, `session_id`, `continue`, `fork`,
`auto`, `title` and `timeout_s`.

**Model names** can be exact (`xai/grok-4.7`) or loose (`grok 4.7`). A version you name must match exactly, and an
ambiguous name returns a list of candidates. Add `#variant` for a reasoning variant.

</details>

<details>
<summary><b>Configuration</b> (environment variables)</summary>

| Variable | Default | Meaning |
|---|---|---|
| `OPENCODE_BIN` | auto-detected | Path to the `opencode` executable. |
| `OPENCODE_DELEGATE_DEFAULT_MODEL` | `opencode-go/deepseek-v4.1-flash#max` | Used when you name no model. `""` means OpenCode's own default. |
| `OPENCODE_DELEGATE_READ_MODEL` | `opencode-go/deepseek-v4.1-flash#max` | Used when you name no model on a read-only run. |
| `OPENCODE_DELEGATE_AUTO` | `true` | `false` makes runs read-only by default. |
| `OPENCODE_DELEGATE_TIMEOUT` | `1800` | Seconds before a run is stopped. |
| `OPENCODE_DELEGATE_MAX_OUTPUT` | `40000` | Most response characters returned to Claude. |
| `OPENCODE_DELEGATE_CWD` | the server's cwd | Base directory for `cwd`. |
| `OPENCODE_DELEGATE_PREFERRED_PROVIDERS` | none | Provider order when several offer a model, e.g. `xai,opencode-go`. |
| `OPENCODE_DELEGATE_PASS_ENV` | none | Extra environment variables to give the runner, comma separated. |
| `OPENCODE_DELEGATE_STATE` | `~/.claude-opencode-delegate-state` | Where tasks are recorded. |

Task folders hold your briefs and the model's output. Folders of finished tasks are deleted after 14 days.

</details>

<details>
<summary><b>Development</b></summary>

```bash
bun install
bun run check    # typecheck, tests, build
```

`dist/` is committed so installs need no build step, and CI fails if it is out of date. Run the watcher by hand with
`bun dist/watch.js 300 600` (period and stale threshold, in seconds). The graphics are built from `docs/diagrams/`
with `bash docs/diagrams/render.sh`.

</details>

## Credits

Built on [claude-opencode-delegate](https://github.com/aashahin/claude-opencode-delegate) by
[aashahin](https://github.com/aashahin), which provides the MCP server, model-name matching, subagent and command.
opencode-crew adds durable background tasks, session-tree cancel, enforced read-only runs, snapshot-based change
reports and the heartbeat watcher. It starts from the original as of 23 September 2026, and the original has moved on
since, so look at both.

## License

[MIT](LICENSE), copyright aashahin and youssbm.
