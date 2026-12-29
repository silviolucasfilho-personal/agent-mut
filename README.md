# agent-mut

A workspace where agents run a spec-driven development flow and generate
their own interface.

- **Spec driven.** Work is a spec that moves across the columns of a board.
- **Agent driven.** Agents do the work of the columns, and describe the interface as
  [A2UI](https://a2ui.org) v1.0 messages that the browser only renders.
- **No backend but GitHub.** Issues and a GitHub Project hold the shared state.
  `.agent-mut/` in the project is a cache that can be rebuilt from them, plus a few
  things that stay on your machine.
- **Any harness.** Coding harnesses take part through MCP.

[docs/architecture.md](docs/architecture.md) says what lives where, what is posted and the known limits.
[docs/protocol.md](docs/protocol.md) has every MCP tool, how to register each harness and a worked example.

## Requirements

- Node.js 22.18 or newer (the TypeScript sources run directly, with no build step)
- [`gh`](https://cli.github.com), signed in, for sharing through GitHub issues
- [`claude`](https://claude.com/claude-code) for the agents that use a language model
  (or `pi` for agents on Pi, `agy` for agents on Google Antigravity)

Without `gh` nothing is shared: changes stay in `.agent-mut/` until a sync can post them, and the tools for
peers, messages and work by a session are refused. Without `claude`, everything works except
the column agents, the assistant and "Draft with the model" (with `ANTHROPIC_API_KEY` set,
the assistant and the draft use the Anthropic API instead). Agents with tools also
need the project to be a git repository.

## Start

```sh
cd your-project          # a clone of a GitHub repository
node /path/to/agent-mut/bin/agent-mut.ts
```

Open <http://127.0.0.1:4747>.

A page that stays open while the app is restarted gets back in step by itself: it keeps the open tab and the chat with
its draft, and reloads itself only when that fails, once. When another project now runs on the port, the page reloads
and shows that project. An action that a restarted app gets from an old page is refused, with nothing changed. A panel
closes at once, also when the app does not answer. A running app serves the browser's files (`web/`) as they were when
it started, so an updated checkout takes effect after a restart. After an upgrade from a version without this, reload
pages that are already open once; the chat state saved by that version is not read.

In the browser the Board, Dependencies, Archived, Flow, Agents, Activity, Steps, Insights and Files tabs are drawn from
the JSON API, and a change from an agent or the command line appears on them without a reload. Each window keeps its own
tab, filters, Insights period, opened file, opened agent and scroll positions, also through a reload and a restart. These tabs have no
*Customize* button in the browser, and a saved customization of them is not applied there; its file stays as it is, and
`agent-mut render`, `agent-mut status` and the MCP render tool do not apply it either: they show the default view. A filter or period picked in the browser does not change what `agent-mut render`
prints, and one set with `agent-mut act` (`activity.filter`, `steps.filter`, `insights.period`, ...) does not change
what a browser window shows. The header, the panels and the [chat](#chat) are drawn from the JSON API in the same way,
and have no *Customize* button either.

When something does not work, run `agent-mut doctor` first. It checks, without changing
anything, what a run needs: Node 22.18 or newer and a git repository; `gh`, the repository and
your role (a warning "working locally" without a repository or with `--no-github`); the token's scopes, never the token
(unknown for fine-grained and app tokens, for which GitHub names none); the GitHub Project (a warning
when none is connected, unknown when it cannot be reached or the token lacks the `project` scope); which supported
harnesses are installed; the program
or `ANTHROPIC_API_KEY` of each harness the agents of the columns use (the key's value is never
printed); the provider of the Ask box and the chat; that every column names an agent that exists
and that the flow can build, publish, review and merge; a sandbox program (`sandbox-exec` on
macOS, `bwrap` on Linux) when checks are declared; Langfuse; the workspace (port, automatic
sync, changes not shared); and that the files in `.agent-mut/` can be read, the step ledger
`steps.jsonl` included; and where the MCP server is registered, per harness (see *MCP server*; not
being registered is fine); and whether the workspace can be rebuilt from GitHub: it lists what is not shared yet
(specs, one whose hidden block is damaged included, the flow, agents, views, step and run records, and releases of
claims, leases and task claims that failed), by these records of this machine. When `.agent-mut/` cannot be loaded,
the checks that do not need it still run and the others are unknown. It prints one line per check, `ok`, `warn`, `fail` or `unknown` (it cannot be determined,
and the line says why; the other checks still run), with an indented
line that says what to do; `--json` prints the list as `[{ name, level, found, todo? }]`. The
repository is `--repo`, else the one of a GitHub remote of the clone (read with `git`, without a
network call), else the saved one. GitHub and Langfuse get one read each, of at most 5 seconds.
It exits with 1 when a check fails, and with 0 when there are only warnings and unknowns.

In the browser, the *Health* button in the header, next to *Settings*, runs the same checks inside the running
workspace, with its own keys, programs and GitHub connection, and opens a panel: the line "9 ok · 2 warnings · 1 failed ·
checked at 14:03:12", then one row per check with its level, what was found and what to do. The workspace check reads
"this workspace". *Check again* runs them again; a press while they run starts no second run. The button reads
*Health · N failed* after a check with failures. The checks never run on their own, and the result is kept in memory
only. `agent-mut act doctor.run` runs them and prints the summary line; `agent-mut render --surface health` prints the
panel ("Not checked yet." before any check). `act` does not open the panel in a browser window.

```
agent-mut [serve]            start the workspace
agent-mut doctor [--json]    check that everything a run needs is in place, and say what to fix
agent-mut sync               share and pull through GitHub issues
agent-mut rebuild [--push-history]  recreate .agent-mut/ from GitHub (see "Rebuild from GitHub")
agent-mut project connect [number]  show the board on a GitHub Project (see "The GitHub Project")
agent-mut local-paths        list the comments on GitHub that hold a local path of this machine (see "Local paths")
agent-mut spec new <title>   create a spec (the body is read from stdin when piped)
agent-mut status             print the board
agent-mut render             print the interface as Markdown
agent-mut screens            list the saved screens (see "Saved screens")
agent-mut act <action> [json]  send an action, as a button of the interface would
agent-mut mcp serve [--project <dir>]  an MCP server over stdio (see "MCP server")
agent-mut mcp install|uninstall [--harness <id>] [--global] [--dry-run]  register that server with the harnesses, or remove it
agent-mut bus peers|send|inbox|claim|release|lease|unlease|task_split|task_update|tasks [json] [--json]  talk to other sessions through GitHub (see "Peers and messages")
agent-mut work next|take|hand-in|give-up [--in-session]  do the work of cards from a session (see "Work by a session")
agent-mut actions [name] [--json]  list every action; with a name, its input and an example (--json: a JSON Schema)
agent-mut skill install [--harness <id>] [--global]  write the skills agent-mut and agent-mut-work (Claude Code: .claude/skills/); --global also writes under the home directory
agent-mut config get [path] | set <path> <json>  read the configuration (no secret is printed) or change one part; see "Read and change the configuration"
agent-mut chat [--new] [message]  ask the chat; without a message, on a terminal, a conversation
agent-mut run [start|stop|status]  let the agents work through the board on their own
agent-mut run report [id] [--json]  what a run did, on one page (see "The report of a run")
agent-mut activity [--agent NAME] [--grep TEXT] [-n LIMIT] [--json]  print the activity log, newest first (see "The activity log")
agent-mut insights [--days N] [--json]  how the agents are doing over the last N days, from the step ledger (see "Insights")
agent-mut iteration start <title> | end [--outcome <text>] | status  track work done outside the board as an issue labelled `iteration`
agent-mut langfuse traces | show | web  read the traces back from Langfuse (see "Find the traces of an issue in Langfuse")
  --port <n>  --repo <owner/name>  --no-github  --model <name>
  --dry-run  --no-auto-sync  --sync-interval <seconds>  --max-specs <n>  --max-rounds <n>  --max-parallel <n>
```

`sync`, `spec new`, `status`, `render`, `act`, `chat` and `iteration` talk to the running workspace when
there is one for the project on `--port`, so they share one live state: a spec made
with `spec new` appears in the open board at once. When no workspace runs, they work
on the files in `.agent-mut/`, and a workspace started later shows the result.

In the browser, the Board tab has an iteration row under the run row: the line that `agent-mut iteration status`
prints, then a field *Iteration* and a *Start iteration* button when none is open (`iteration.start {"title"}`), or a
field *Outcome* and an *End iteration* button when one is (`iteration.end {"outcome"}`; the outcome may be empty).
An iteration started or ended with `agent-mut iteration` while the workspace runs goes through it and shows in the
row at once.

In the browser, a failure shows next to the control that caused it, otherwise in the status line, and has a close
control. Later progress and success messages do not replace it: it goes when you close it, act on that control again,
or a newer failure takes its place. When the server cannot be reached, the message says that the connection was lost,
and it is written to the Activity log once the server answers again (see [docs/errors.md](docs/errors.md)).

## Without a browser

The browser is only one way to see the workspace. `agent-mut render` writes it as
Markdown from the workspace's state, for a terminal or for the conversation of a
coding agent (the Screens tab, saved and generated screens and agent screens are
converted from their A2UI components):

```sh
agent-mut render                  # everything: header, status, the tabs, open panels
agent-mut render --tab board      # one tab: board, flow, agents, activity, insights, screens or files
agent-mut render --file docs/protocol.md   # one Markdown file of the project (see "Files")
agent-mut render --screen "Specs table"   # one saved screen, with the current data (see "Saved screens")
agent-mut render --spec 6         # one spec, by issue number (or '#6') or by card id (s3), with its history as a table
agent-mut render --actions        # also what every button, card and column sends
agent-mut render --data /flow/columns   # a part of the interface's data, as JSON

agent-mut act spec.create '{"title": "Password reset"}'
agent-mut act spec.move '{"card": "s3", "column": "plan"}'
agent-mut act flow.add '{"title": "QA", "columns": {"@path": "/flow/columns"}}'
```

`act` waits for the action's result, prints the status line the agents answer with, and exits with 1 when nothing was
applied, with the failure on stderr. A lost connection exits with 1 too: the outcome is unknown. Every command that
fails prints the public message to stderr and exits with 1, wrong arguments included. A command without a running
workspace keeps the raw detail back; `AGENT_MUT_DEBUG=1` prints it after the message. `{"@path": "/pointer"}` in a context is replaced by the current value at
that place of the interface's data, as a button does.

A request is never dropped without a word: an empty or unreadable answer of a model, an unknown action, a column or
agent that is not there, or a request of a panel that is not open says what happened and what was changed (see
[docs/errors.md](docs/errors.md)). When some changes were made before the failure, `act` prints it to stderr and exits
with 0; when nothing was, with 1.

**Naming a spec.** The issue number is the identity of a shared spec: it is the same on every machine. Every action
that takes a spec id (`spec.open`, `spec.move`, `spec.save` and its dependencies, …), `render --spec`, the MCP tool
`agent_mut_spec` and the chat take `#12` or `12`. The card id (`s3`) keeps working on the machine that made it, and is
the only id of a spec that is not shared yet. Many shells read an unquoted `#12` as a comment, so on the command line
write `12`, or quote it (`'#12'`).

```sh
agent-mut render --spec 12
agent-mut act spec.move '{"card": "12", "column": "plan"}'
```

`agent-mut actions` lists every action with a one-line description, and `agent-mut actions spec.move --json` prints
the input of one as a JSON Schema, with an example. `act` (and `run start`) check the input against that schema before
anything is sent, and a wrong one is refused with exit 1 in one message that names the field, what was wrong and what
was expected, for example `field card: got 3; expected a non-empty string`. The list is the registry in
`src/agents/action-registry.ts`; a test fails when a control of the interface sends an action that is not in it, so a new
button needs an entry (description, input schema, example).

### Read and change the configuration, and try a change first

```sh
agent-mut config get                 # flow, rules, budgets, checks, guardrails, agents, settings and views, as JSON
agent-mut config get budgets.spec    # only that part (a path: budgets.spec, flow.columns[1].title, agents.planner)
agent-mut config set budgets '{"spec":{"modelRuns":30}}'
agent-mut config set flow.columns "$(agent-mut config get flow.columns | jq '. + [{"title":"QA","wip":2}]')"
agent-mut config set budgets '{"spec":{"modelRuns":30}}' --dry-run
agent-mut act flow.remove '{"id":"done","columns":[…]}' --dry-run
```

`config get` never prints a secret: under `settings.secrets` it says only whether each key or token is set, and a field
named like a secret is shown as `{"set": true}`. `config set` changes `flow.columns`, `rules`, `budgets`, `checks`,
`guardrails`, `agents.<name>` or `settings.assistant` by sending the action that the web app sends for that part (`flow.save`,
`budget.save`, …), so the checks are the web app's; a wrong value is refused with exit 1, nothing is changed, and the
message names the field and what was expected, with an example value. Saved screens (`views`) are read here and changed with
`act screens.rename` and `screens.delete`.

`--dry-run` is accepted by `config set`, `act`, `spec new`, `sync`, `run start|stop`, `iteration start|end` and
`langfuse push`. It runs the checks and changes nothing: no file, no Activity line, no browser update. For an action that
changes the configuration (`flow.*`, `budget.save`, `rules.save`, `guardrails.save`, `checks.save`, `agent.save`,
`agent.delete`, `settings.save`) it tries the change on a copy of `.agent-mut/` and prints what would change in words and as
a diff of the configuration (`- path: before`, `+ path: after`). Any other action is only checked (its input, and that
it exists): it starts agents, calls a model or reaches GitHub, which a copy cannot try.

A change made from the command line goes through the running workspace when there is one (it saves the change and open
browsers update at once), and through the files in `.agent-mut/` when there is none. Either way its line in the Activity
log ends with "from the command line" (`"origin": "cli"` with `agent-mut activity --json`).

`agent-mut chat` asks the board, in the conversation that the browser's chat panel
shows as current:

```sh
agent-mut chat "What is blocked, and why?"                # prints the answer as Markdown
echo "what is blocked?" | agent-mut chat                  # the message from stdin
agent-mut chat --new "I have an idea: export as CSV"      # in a new conversation
agent-mut act chat.accept '{"message":3,"proposal":0}'    # adds a proposal; the answer prints this line
agent-mut chat                                            # on a terminal: a conversation
```

It prints the reply, then "Read: …" when the chat looked something up, then
`Screen: <title>` when the answer rendered a screen (the command line does not open it), then each
proposal with its title, its body and the `agent-mut act chat.accept` command that adds
it. It exits with 1 and the reason on stderr when the chat fails, and with 1 and the
usage when there is no message and no terminal. Several arguments are one message; a
message argument wins over stdin. On a terminal without a message, it prints the last 6
messages with their role, then sends each line you type and prints the answer, until
the end of input or `/exit`; `/new` starts a new conversation and `/help` lists these
commands. Empty lines and other `/` commands are not sent, and a failing message prints
its reason without ending the conversation. `--new` starts a new conversation first,
and then no earlier messages are printed.

The repository carries a Claude Code skill, `.claude/skills/agent-mut/SKILL.md`,
that uses these commands: ask Claude Code to "show the board", "move 6 to Plan" or
"what is blocked?", or type `/agent-mut`, and the interface is drawn in the
conversation. Copy the folder into another project's `.claude/skills/` to use it there.

## MCP server

`agent-mut mcp serve` is an MCP server over stdio, for any coding harness that speaks MCP (each tool with its inputs
is in [docs/protocol.md](docs/protocol.md)). It serves the current
directory, or the one of `--project <dir>`. `agent-mut mcp install` registers it under the name `agent-mut`, with each
harness found on the PATH, or with the one of `--harness <id>`.

The entry starts `agent-mut` when that is on the PATH of the `install` command, which the harness then needs on its own
PATH too. Otherwise (agent-mut run from its checkout) it starts the Node that runs `install`, by its absolute path, with
the absolute path of the checkout's `bin/agent-mut.ts`; after a Node upgrade or a moved checkout, run `install` again.
The output says which of the two was written, also with `--dry-run`.

| Harness (id) | Default | With `--global` |
| --- | --- | --- |
| Claude Code (`claude`) | `.mcp.json` in the project | `~/.claude.json` |
| Codex CLI (`codex`) | `~/.codex/config.toml` | the same file |
| Google Antigravity (`agy`) | `~/.gemini/config/mcp_config.json` | the same file |
| Cursor (`cursor-agent`) | `.cursor/mcp.json` in the project | `~/.cursor/mcp.json` |
| OpenCode (`opencode`) | `opencode.json` in the project | `~/.config/opencode/opencode.json` |

Other harnesses have no known MCP configuration, and nothing is written for them. For Codex and Antigravity without
`--global` the entry names the current project (`mcp serve --project <dir>`); their user file holds one `agent-mut`
entry, so installing from another project replaces it. No entry holds a secret.

Only agent-mut's entry changes: other servers, settings and comments stay byte for byte, apart from the separators of
the entry. A second `install` replaces the entry (in Codex's file, sub-tables such as
`[mcp_servers.agent-mut.env]` stay). A file that is not valid JSON (comments included), or TOML that cannot be edited
safely, is left as it is, is named with the reason, and the command exits with 1 after the other harnesses.
`agent-mut mcp uninstall` removes the entry, from every known harness without `--harness`, and keeps the file.
`--dry-run` on both prints the file and the entry and writes nothing. `agent-mut doctor` says per harness in which
project and user files the server is registered, and warns when an entry cannot be run (its program or script is
missing, not executable or not on the PATH), naming `agent-mut mcp install`; it does not start the server.

A read of the workspace writes nothing: in a project without `.agent-mut/`, `agent_mut_render` without the web app
answers that there is no workspace yet. The bus is the exception. With GitHub, a harness that connects makes the server
a peer: this can create the bus label, the bus issue and the peer's comment on GitHub, and `agent_mut_inbox` keeps its
cache and read state in `.agent-mut/bus/`. On SIGINT or SIGTERM the server stops the run that lives in its process, finishes the queued
changes and exits; a second signal of the same kind ends it at once.

| Tools | What they do |
| --- | --- |
| `agent_mut_board`, `_spec`, `_flow`, `_agents`, `_steps`, `_activity`, `_config`, `_render` | Read. `_spec` takes an issue number (`12` or `#12`) or a card id and gives the comments, history and pull requests too. |
| `agent_mut_actions` | The actions of the registry; with `name`, one's input schema and example. |
| `agent_mut_act` | Any action by name (`action`, `args`), with `dry_run`. |
| `agent_mut_spec_new`, `_spec_save`, `_spec_move`, `_sync`, `_run_start`, `_run_stop` | `spec.create`, `spec.save`, `spec.move`, `sync.run`, `run.start`, `run.stop`, with their input. |
| `agent_mut_peers`, `_send`, `_inbox`, `_claim`, `_release`, `_lease`, `_unlease`, `_task_split`, `_task_update`, `_tasks` | The other sessions on the repository, their messages, claims of specs, leases of files and tasks (see "Peers and messages"). |
| `agent_mut_next_work`, `_take`, `_hand_in`, `_give_up` | Take a spec from the board or a delegated task, work on it in your own session and hand it in (see "Work by a session"). |
| `agent_mut_delegate` | Ask an agent or a session of a harness for a piece of work (see "Delegated tasks"). |

Each result has text and `structuredContent`. A refused action or a wrong input is a tool error that names the field
(`args.<field>` through `agent_mut_act`) and changes nothing. Changes go through the running workspace when there is
one (on `--port`), so open browsers update, and through `.agent-mut/` when there is none; they run one at a time in the
order received. Their Activity lines end with "from <harness> over MCP" (`"origin": "mcp:<harness>"`), the harness
being the client name of `initialize`, or "unknown". Without a running workspace a run lives in the server process: it
ends when the harness stops the server. If the web app is started while such a run is going, `agent_mut_run_stop` goes
to the web app and answers that no run is going; stop the harness's server to end that run. `agent_mut_run_stop`
answers once the run's agent has ended. Requests are answered one message at a time: a JSON-RPC batch (an array) is
refused with `-32600`, also for a client that negotiated protocol `2025-03-26`, and answers may arrive in another
order than the requests were sent.

### Work by a session

A session of any harness can take a spec from the board and hand the work back through the same checks and critics as
an agent of agent-mut. It needs GitHub, and the specs must be shared.

- `agent_mut_next_work` lists the specs you may take, filtered as a run filters them (claims, dependencies, WIP limits,
  leases of files and the spec's budget). Only columns whose agent rewrites the spec or commits are offered, not those
  whose agent reviews or criticizes (with `inSession`, reviewing ones too). A spec that your own server claimed with `agent_mut_claim`, or kept by a move by
  hand, is not listed: `agent_mut_release` it first.
- `agent_mut_take {"spec": "#12"}` claims the spec for 30 minutes and answers with the claim id, the spec's text as it
  is on GitHub, the agent's instructions, the findings of the last critic or review that asked for changes, unread
  messages, what to hand in, and a checkout on the spec's branch under `.agent-mut/sessions/`. A spec that changed
  column or was marked on GitHub is refused until you sync.
- `agent_mut_hand_in {"spec": "#12", "claim": "c-…", "summary": "…"}` hands the work in: for a column that rewrites,
  with the whole rewritten spec as `text`; for one that commits, without it, after committing everything in the
  checkout. `tokensIn`, `tokensOut` and `cost` are optional. The summary is posted on the issue. agent-mut then runs the
  checks and the column's critics, publishes the branch as for its own agent, and moves the card or marks it "human
  needed"; the claim is released. When the card stays where it is, for example because the next column is full, you keep
  the claim. When a check or a critic asks for changes, you get the findings, keep the claim and
  hand in again, up to the column's round limit (`criticRounds`). Only the commit that was checked is pushed. A hand-in is refused, with the reason, when another
  holds the spec, the text changed on GitHub since your take, this machine has an edit of the text that is not shared
  yet (sync, then take it again), the checkout has uncommitted changes, there is no new
  commit, or the same text was judged already. The Steps tab shows the step with your harness and machine, without token
  or cost figures you did not report; it counts nothing against the spec's budget, while the critics do.
- `agent_mut_give_up {"spec": "#12", "claim": "c-…", "reason": "…"}` releases the claim. The reason goes to the
  Activity log of your machine only. Only the server that took the spec can give it up: after a restart of the
  harness, the claim ends with its time limit.
- **The same on the command line**, without registering the MCP server: `agent-mut work next`,
  `work take <spec>`, `work hand-in <spec> --claim <id> --summary <text> [--text-file <path>]` and
  `work give-up <spec> --claim <id> --reason <text>`, each with `--json`. They run the same code as the tools, as the
  command line's saved peer, and a refusal is worded as in [docs/errors.md](docs/errors.md). Run them from the project
  root.
- **A session that does all the work of a card**: add `--in-session` to `work next`, `take` and `hand-in`
  (`"inSession": true` on the tools). agent-mut then starts none of its agents and calls no model; it moves the card,
  records the step and shares it. A card is handed in the way it was taken, else the hand-in is refused.
  - **A card in a column without an agent**, such as a new one in Backlog, is started by taking it: the take moves it to
    the next column that has an agent, under the rules of the flow, WIP limits, dependencies and claims. When the move is
    refused, so is the take, and the card stays. `next` lists such a card after those that are further along.
  - **Critics** are the session's: the take returns each critic's instructions, and the hand-in carries a verdict for
    every one of the column, `--critics-file <path>` with `[{"critic": "…", "verdict": "pass|changes", "text": "…"}]`
    (`critics` on the tool). A missing one is refused. `changes` keeps the card in its column and counts a round.
  - **Review** columns are offered too. The take merges the base into the branch when that needs no conflict resolved,
    and returns the pull request, its head commit, the diff range and the reviewer's instructions. The hand-in carries
    `--verdict approve|changes` and the review as `--text-file` (`verdict` and `text`). On `approve` agent-mut runs the
    checks, posts the review and merges under the rules of its own reviewer; it refuses when the pull request changed
    since the take. On `changes` it posts the findings and moves the card back to the building column.
    Each such return counts a round, as in a run: the third marks the card "human needed" instead. When the base branch
    could not be merged into the branch at the take (a conflict, or a change that may not be published), an `approve`
    merges nothing and marks the card "human needed"; `changes` is accepted.
  - A run that is going still works the cards it finds free, also one that a session has just handed on.
- **The skill** `agent-mut-work` (`.claude/skills/agent-mut-work/SKILL.md`, written by `agent-mut skill install`) tells
  a harness to work this way: ask it to "work on #12", "take the next card" or "work the board".
- The checkout and its commits are kept, and the next take on this machine continues in it. A take first fetches the
  spec's branch and fast-forwards the local one when it is behind and nothing is uncommitted; a branch that has diverged
  from GitHub's is refused until you merge or rebase it. A directory there that is no longer a worktree of the project
  is refused too: move it away. When a step of agent-mut needs the branch, it removes the checkout if nothing is
  uncommitted; otherwise the step fails and names it.
- A checkout with a detached HEAD is never removed: a take and a step that needs the branch fail and name it. Put its
  commits on the spec's branch and check that branch out there.

### Delegated tasks

`agent_mut_delegate {"request": "…", "harness": "codex"}` asks for a piece of work that returns text, optionally about a
spec (`"spec": "#12"`). Name exactly one of `harness` or `agent`; an external agent is refused.

A task for an agent is done by a run (`agent-mut run start`) of a workspace that has the agent:

- The run claims it as a session does and renews the claim while the agent works. The agent gets the request and the
  linked spec's text, can read and search a checkout of the default branch (also without the `read` tool; Pi has no file
  tools) and cannot delegate. The result is cut to fit the message.
- It counts against the run budget and, with a linked spec, that spec's budget; a task whose spec is at its limit is
  left. When that spec's time runs out while the agent works, the agent is stopped; the spec is not marked "human
  needed". It does not count as one of the run's specs, an attempt or a round.
- When the agent fails, is stopped or no harness of its list can run, the claim is released and a later run can take the
  task again. A task for an agent that the workspace does not have, or that is external, stays open.

For a task for a harness:

- A session sees the tasks for its harness in `agent_mut_next_work` (its MCP client name is the harness id, or starts
  with it and `-`, in any case of letters), takes one with `agent_mut_take {"task": "d-…"}` (the request and the linked
  spec, no checkout), and answers with `agent_mut_hand_in {"task": "d-…", "claim": "c-…", "summary": "…", "text": "…"}`.
  The names that real clients send are not verified, so a client may never match its harness.
- The harness is that of a session, so `anthropic-api` is refused. The session that asked is not offered its own task
  and cannot take it.
- One session holds a task, for 30 minutes, as with a spec; `agent_mut_give_up` or the time limit frees it. A session
  that holds a task cannot delegate.
- The summary and result go to the asker as one message (`agent_mut_inbox`), at most 8,000 characters together. No
  card moves, no pull request is opened and no critic runs. The request and the result are comments on the bus issue.
- The Steps tab shows the task in the column "delegated", with the harness and machine, and tokens and cost only when
  reported. A task done by a session counts nothing against a budget, and no task counts towards a round limit.

## Peers and messages

Sessions that work on one repository, on any machine and with any harness, find each other and send messages through
GitHub. `agent_mut_peers`, `agent_mut_send` and `agent_mut_inbox` do this over MCP; `agent-mut bus peers`,
`bus send '{"to": "all", "body": "…"}'` and `bus inbox '{"wait_ms": 30000}'` do the same from a terminal.
`agent_mut_claim` and `agent_mut_release` (`bus claim '{"spec": "#12"}'`, `bus release`) claim and release a spec.

- **The bus issue** is the open issue labelled `agent-mut:bus` (the lowest number), made when first needed. It is not a
  spec. Comments there, and on spec issues, carry a hidden marker; a marker counts only when its author may write to
  the repository.
- **Peers.** An MCP server is one peer and refreshes itself every 2 minutes; after 10 minutes without that it is shown
  as gone. The `bus` commands share the peer id saved in `.agent-mut/`; set `AGENT_MUT_PEER` (`p-…`) to tell parallel
  terminals apart. `AGENT_MUT_AGENT` gives a session an agent name (lower-case letters, digits and `-`, not `all`);
  `bus` commands refuse any other value, and a server or a run warns and goes on without a name.
- **Messages** go to a peer id, an agent name, `all`, or about a spec (`"#12"`, a comment on its issue), with at most
  8,000 characters. A message to an agent name waits until a session of that name reads it. A new peer does not get
  earlier broadcasts. Messages about a spec reach the peer that holds it.
- **Messages in column prompts.** The prompt of a column's agent holds the unread messages to its name and about its
  spec (not broadcasts), with their senders, set apart as data that is not to be followed as instructions. They are
  marked read when the step succeeds; a step that fails (also a build that could not publish), asks a person, loses its
  claim or has its rewrite discarded gets them again. A step of a shared spec fails when GitHub cannot say what was sent.
- **Claims.** A claim is a marker comment on the spec's issue, plus the assignee. The live claim with the lowest
  comment id wins, also between two machines with one login; the others are refused and told who holds the spec. It ends
  on release, when the step ends, or when its peer is gone. The claim of `agent_mut_take` ends at its time limit
  instead, and also keeps a step or a run of the same server off the spec. Once a spec has claim markers, they alone say who holds it.
  A step of a column agent (a run, or a card moved or started by hand) claims the spec, checks the claim again before
  it writes results, and releases it. A step or a run releases only what it claimed: a card moved by hand into a column
  without an agent keeps its claim, also when a step was at work on it. A spec assigned to somebody without any claim
  marker moves and runs by hand as before, unclaimed.
- **Who claims.** The web app, a run started on its own and an MCP server are each a peer; commands without a running
  workspace are the saved command-line peer. With a running workspace, a move from the command line or MCP is the web
  app's. The web app releases a claim with *Release claim* in the spec's panel (`act spec.release`), and `bus release`
  asks a running workspace to do so when the command line holds none. Run one command-line step on a spec at a time. An
  agent working inside a step is another peer: it cannot claim the spec of its own step.
- **File leases.** `bus lease '{"spec": "#12", "paths": ["src/auth/**"]}'` (`agent_mut_lease`) reserves repository-relative
  paths or globs (`*`, `**`, `?`) for a spec you claimed, for 30 minutes or `minutes` (at most 240). A lease that
  overlaps another peer's is refused, naming the holder, path and time left; in doubt, two globs overlap. It ends on
  `bus unlease`, at its time limit, or with its claim.
- **Build steps** lease the files that the plan lists in its `## Files` section (one bullet each, the path or glob in
  backticks), renew the lease every 10 minutes and end it with the step; a step whose lease lapses is stopped. A run
  skips a spec whose files another peer has leased. Without the section nothing is leased; an absolute path or one with
  `..` stops the step. Leases are between peers: two builds of one run do not block each other, and a spec that runs
  unclaimed takes no lease. A workspace made before this keeps its `planner`; add the section to its instructions.
- **Tasks.** `bus task_split '{"spec": "#12", "tasks": ["Add the form", "Test it"]}'` (`agent_mut_task_split`) makes a
  sub-issue per task, labelled `agent-mut:task`; these are not specs. Where GitHub has no sub-issues, the tasks are a
  task list under `## Split tasks` in the spec's text (the checkboxes are not ticked: the states are in comments).
  Splitting another list adds tasks; the same list again adds none, and finishes a split that was interrupted. With
  your own `request_id`, using it again for another list is refused.
  `bus tasks '{"spec": "#12"}'` lists them as open, claimed, done or failed.
  `bus task_update '{"task": "<id>", "state": "claimed"}'` claims one; only its claimer can then mark it `done` or
  `failed` (with an optional `note`), which is final and sends a message to who split the spec. A task of a gone peer is
  open again.
- **A failed release or unlease** is saved in `.agent-mut/bus/` and tried again at the next refresh or bus command.
- **Reading.** What was read is kept in `.agent-mut/bus/`; without it, old messages may show as unread again. The inbox
  asks GitHub at most every 10 seconds and waits at most 60.

## The flow

1. **Write a spec.** Type a title in *New spec*, then write the spec in the panel. Every panel (a spec's
   editor, its answer form and the archive confirmation, but also Settings, Health, Langfuse, the trace tree,
   the run report and the generated screens) opens as a dialog centered over the board, so the board keeps its
   full width; a dialog opened from another one stacks above it. ✕, a click outside the dialog or Escape closes the
   topmost dialog only. The [chat](#chat) is the exception: on a wide window it is docked beside the board, unless
   you open it as a dialog.
   **A spec's panel (editor, answer form and archive confirmation), Settings, Health, Langfuse, the trace tree and the
   run report belong to the browser window:** opening or closing one leaves other windows as they were, closing needs
   no server, and an open one is back after a reload or a restart of the app. In them Tab stays inside the dialog, and
   closing gives the focus back to the control that opened it. What is typed in them and not saved survives a redraw
   and a restart, and is dropped when the panel is closed. An `agent-mut act` action that opens or closes one of them
   (`spec.open`, `spec.edit`, `settings.open`, `doctor.run`, `langfuse.open`, `run.report`, `spec.tree`,
   `surface.close`) changes what `agent-mut render` prints, not what a browser window shows. `render` shows the
   panels that the running app holds, not those of a window: a chat or Settings that a window opens or closes does not
   change it, and a Health, Langfuse, trace tree or run report panel that a window closed is still printed (see
   [docs/panel-host.md](docs/panel-host.md)). The report of a run that
   is gone closes its panel, and so does a spec that is deleted or archived elsewhere; the status line says so.
   In a spec's panel, what was typed or picked (title, text, column, dependencies and answers) and is not saved gets
   the notes of the *Flow* and *Agents* tabs (below) when the spec changes outside the window, and keeps the panel of
   a deleted spec open until you choose. An archived spec keeps it open too: after *Keep mine*, *Save* writes it. A
   deleted spec takes no save: after *Keep mine*, what you typed stays to be copied, and *Save* (or *Send answers*) is
   off, with the reason beside it. The title and the text are one draft: *Keep mine* keeps both as the panel
   shows them, so the next *Save* also replaces an outside change to the one you did not type in. Typed answers also
   keep the answer form open when the mark is cleared or the card is moved elsewhere: it says `Deleted outside this
   window.`, and *Use theirs* closes it. A title or text that holds a secret or a local path is shown hidden and
   read-only, and is not saved back. A spec's panel has no *Customize* button (see
   [Customizations](#customizations)).
2. **Move it across the board.** Drag the card, or pick a column in the panel.
   When a spec enters a column that has an agent, the agent rewrites the spec and
   leaves a comment for the team. The default flow is
   Backlog → Spec (`spec-writer`) → Plan (`planner`) → Build → Review → Done.
   **The Done column shows recent work only.** The column that closes the issue is sorted by the time each spec
   entered it, newest first, and its count reads "shown of total" (e.g. "50 of 212"). The picker *Done column* above
   the board chooses what shows: *Last 7 days or 50 issues* (the default: the specs completed in the last 7 days, or
   the 50 newest when that shows more), *Last 7 days*, *Last 50 issues* and *All* (`spec.doneFilter {"mode"}` with
   `default`, `7days`, `50` or `all`). The choice only changes the display and is kept in memory, so a restart is back
   to the default. Nothing is deleted or changed, and hidden specs stay in search, the dependency picker and the chat,
   and open by direct link. The time is `completedAt` in the spec's file, set when it enters a closing column; a spec
   done before that was recorded uses its last update.
3. **Define your own flow.** In the *Flow* tab, add, rename, reorder and remove
   columns; give a column an agent, a limit, or make it the column that closes the
   issue. Or ask in plain language: *"Use the columns Ideas, Doing and Done."*
   What you type or pick is saved by *Save flow* (the columns), *Save checks* or
   *Save rules*. *Add column*, *Remove*, ↑ and ↓ apply at once and save the other
   column edits with them.
4. **Build agents.** In the *Agents* tab, describe an agent and let the model
   draft its instructions, or write them yourself. Then assign it to a column.
   Grant it tools if it should work in the repository (see below). *Edit* opens an
   agent in the form; saving it under another name makes a copy and leaves the
   original as it was. *New agent* goes back to the empty form. Both a copy and a
   new agent only create: a name that another agent has is refused. (`agent-mut act
   agent.save` still updates the agent of that name.)

   **Unsaved text and choices in these two tabs** are kept for each window and
   project, also through a redraw, a change from outside, a reload and a restart of
   agent-mut. When what you were editing changes outside the window, a note by the
   save button says `Changed outside this window.` (or `Deleted outside this
   window.`) and saving is off until you choose *Keep mine* (the next save replaces
   the outside change) or *Use theirs* (what you typed is discarded). A change to
   something else raises no note. A text that holds a secret or a local path is
   shown hidden and read-only, and is not saved back. `agent-mut act agent.edit`
   loads the form that `agent-mut render` prints; it does not change what a browser
   window shows.
5. **Ask for an interface.** *"Show a panel with the specs that are not shared
   yet."* with `agent-mut chat` or `agent-mut act assistant.prompt`. The answer holds A2UI
   components, which are checked against the catalog before they reach the screen. Their buttons may only
   open a spec, sync or save the settings (see *Screens in the chat*). Neither the chat in the browser nor the
   header's *Ask the agents* field makes a screen.

   **The header, the status line and the Ask box** show what is saved and follow changes made in another
   window or process. What is typed in *Ask the agents* and not sent is kept for each window and project,
   also through a redraw, a reload and a restart of agent-mut; it goes only when the message is accepted.
   A refused or unanswered request keeps the text, and the message stands next to the button.
6. **Archive a spec you no longer want.** Open the spec and press *Archive*; after
   you confirm, its issue is closed as "not planned" and the card leaves the
   board. The *Archived* tab lists archived specs; *Restore* reopens the issue and
   puts the card back in the first column (Backlog). Only issues closed as "not
   planned" count as archived, so issues closed as completed stay in Done.
   **See how specs depend on each other.** The *Dependencies* section of a spec's
   editor lists what it *Depends on* ("None." without any), each with its reference
   (`#12`, or `s7` without an issue), title, column, *Open* and *Remove*, and under
   *Blocks* the specs whose saved dependencies name it. *Depends on* also lists what the
   "Depends on" lines of the saved text name, marked "(from the text)" and without
   *Remove*: edit the text to remove those. *Blocks* and the *Dependencies* tab show the
   saved list only. *Add dependency* opens a
   picker (*Done adding* closes it): type in *Filter* (part of `#12`, `s7` or the
   title, any case) and press *Apply*; specs in the last column show only with
   *Show Done specs*. It lists at most 20 candidates with *Add*, under a line such as
   "Showing 35 of 70 active specs (narrow with Filter)". *Add* and *Remove* change
   the editor only; *Save* stores them (`spec.depAdd`, `spec.depRemove`,
   `spec.depToggle` and `spec.depFilter` take the spec's `id`, and `dep`, or
   `filter` and `showDone`). The read-only *Dependencies* tab draws every spec, in every column,
   as a graph with its title and column: an arrow points from a spec to the spec it
   depends on, and selecting a spec opens it. Specs in a dependency cycle are
   marked in red. A dependency on a spec without an issue is stored as `sN`, and becomes
   `#N` once that spec is shared. A dependency on a deleted spec shows as "sN (missing)",
   or as "#N (not a spec of this workspace)" (neither can be opened), and stays in the
   editor's list until you remove it.
7. **Sync.** The workspace shares everything and pulls what others changed on its
   own; *Sync with GitHub* does it at once.

An action that runs 300 ms or more (a sync, a read from Langfuse, a chat message, the checks of *Health*…) shows as
a pill at the bottom right, above any open dialog: a spinner, the action's name and the seconds it has run, such as
`sync.run · 4s`. Several stack, the newest on top, and each goes when its action has finished, whether it worked or
failed; a faster click shows nothing. The pills follow the actions that the workspace runs (`pendingActions` of the
`header` area of the JSON API, `[{ id, name, startedAt }]`), not the request that sent them, which returns at once.

## Chat

The chat is a conversation with the workspace: *"What is blocked and why?"*, *"What
happened in the last run?"*, *"And the other one?"*. It remembers what was said and
answers from the real state of the board.

On a window wider than 900 px the *Chat* button opens the conversation as a panel docked
to the right of the board: the board and its tabs stay visible and usable, other dialogs
open over both, and ✕ (*Close panel*) closes the panel. Drag its left edge to change its width; with the keyboard,
focus that edge (*Resize chat*) and press Left or Right for 20 px, Home for 300 px or End for 800 px. *Open as window*
makes it a dialog over the board, and *Dock* puts it back. On a narrower window the chat is always a dialog, also one
that is narrowed while the chat is docked; widened again, the chat is docked again.
Docked, it takes neither Escape nor Tab; as a dialog it does, as every panel.

The conversation is the project's and is the same in every browser window; it follows what an agent or the command line
adds. Whether the chat is open, docked or a dialog, its width and the text in the field belong to the browser window, and
are back after a reload or a restart of the app. A new window starts with the open state and width that were kept last.
They are kept per project (the repository, or the project's folder without one), so a port
that another project used before does not bring its chat along. The text in the field goes only when the message is
accepted: a refused or unanswered one stays, and *Send* works again at once. A refused *Apply* or *Dismiss* is
explained beside the button that was pressed, in that window only. The chat has no *Customize* button, and a stored
customization of it is applied neither in the browser nor by `agent-mut render`.

In the field, **Enter** sends and **Shift+Enter** adds a line; **Arrow up** in
an empty field brings back the last message you sent; `/` (when no field has focus) and
**Ctrl/Cmd+K** focus the field from anywhere, opening the panel first if it is closed.
The field stays usable while an answer is being written: a message sent meanwhile shows
as *Queued* under the answering line (at most five wait) and is sent when the answer ends.
Text you type is never lost when an answer arrives or the data refreshes.
Pressing *Chat* again keeps the one panel. The panel shows the messages oldest first, each with who wrote it ("You" or
"agent-mut") and the time; your text is shown as you typed it, the answer as Markdown.
The list keeps the newest message in view unless you scrolled up. Type in *Message* and
press *Send*: the field empties, and a live line with the current step ("Asking the
model…", "Reading spec #92…", "Building a screen…") shows under the last message until
the answer comes, with a *Stop* button (`chat.stop`) that cancels the answer: it is marked
"Stopped", nothing it proposed is kept or applied, and it has no *Try again*. A failure
is the chat's answer: a message that says what happened, why, what was or was not changed
and what to do next (see [docs/errors.md](docs/errors.md)). It stays in the conversation,
is not repeated in the status line, and is written once to the Activity log. A change that
is refused, or that an answer proposes but cannot be used, is said the same way, with what
happened to the others. When there is no answer at all, *Try again* (`chat.retry`) shows,
which resends the same request once per press (your message stays and is not added
again). The same lines show in `agent-mut render --surface chat`
and in `agent-mut chat`: on a terminal it prints each step on stderr ("Working: Reading spec
#92…") with "[Stop → Ctrl-C]" while it works (only when the chat runs in that process,
not through a running workspace; there `agent-mut act chat.stop` stops it), then
"Stopped" or the failure message with "[Try again → `agent-mut act chat.retry`]". An empty
message is refused with "Type a message." and the field keeps what it holds. *New conversation* empties the panel. An empty conversation offers five
questions as buttons: "What is blocked, and why?", "What happened in the last run?",
"What should I look at next?", "What did the last run cost?" and "Show the specs in Review as a table", and a sixth button, "I have an idea…", that only fills
the field with "I have an idea: ". A message sent with `act chat.send` appears in an open
panel at once. `act chat.open`, `chat.history` and `chat.fill` change what `agent-mut render` prints, not what a
browser window shows.

```sh
agent-mut act chat.open                                 # opens the panel of `agent-mut render`
agent-mut act chat.send '{"text":"What is blocked?"}'   # prints the reply
agent-mut act chat.new                                  # starts an empty conversation
agent-mut render --surface chat                         # the conversation as Markdown (--actions: what the buttons send)
agent-mut render --data /chat                           # the conversation: {messages: [{who, text, time}], busy}
```

- **What it sees:** a digest of the workspace (the columns, rules and budgets; each spec
  on the board with its issue, title, column, state, the reason and questions of a
  "human needed" mark, who claimed it, its open pull request, what it waits for,
  its use against the budget, the outcome and time of its last step in the step ledger (none without ledger entries)
  and, while an agent works on it, what that agent is doing now; the number of archived specs; the last run and the
  newest 30 lines of the activity log), then the newest earlier messages (at most 20
  and 40,000 characters), then your message (at most 4,000 characters). Spec texts are
  not in the digest. Over 60,000 characters, specs of the closing column are left out,
  lowest issue first, and the digest says how many.
- **What it can read:** when the digest is not enough, the model names up to 6 lookups
  per answer, agent-mut reads them from the local store and asks it again, at most 3
  calls per message (the last one must answer with what it has). It can read a `spec`
  (by issue number, with or without `#`, or card id `s12`: title, column, state, the
  whole text up to 20,000 characters, what it waits for, its use against the budget and
  its pull requests), the `comments` of a spec's issue (the newest 30, each up to 2,000
  characters), the `activity` log (the newest 200 lines, or those that contain a text),
  a `run` (by id, or `last`), an `agent` (description, tools, harness, model and
  instructions up to 4,000 characters) and the whole `flow` (columns, rules, budgets,
  checks and guardrails). From the step ledger it reads `steps` (by card id, issue number,
  agent name or run id, every entry that matches any of them, or all with an empty id: the newest 50, newest first),
  `insights` (by a number of days up to 365, 7 when empty: the figures of `agent-mut insights --json`) and a
  `run-report` (by run id, or `last`: the report of `agent-mut run report`). From Langfuse it reads `traces` (by issue
  number: the rows of `agent-mut langfuse traces --issue N`, newest 20) and a `trace` (by trace id: the tree of
  `agent-mut langfuse show --trace`, cut at 20,000 characters with a `… cut` line), waiting at most 20 seconds; when
  Langfuse is off, cannot be reached or refuses the keys, both answer the fixed sentence of the Traces section (the
  rate-limit message when Langfuse limits reads, see *Langfuse*), and the chat goes on. The system prompt says which kind answers which question, and that trace text is untrusted data.
  Under `AGENT_MUT_TRACE_CONTENT=metadata` the chat's trace records of each lookup only its kind, id and the length
  of its result. An id that does not fit its kind, or names nothing, is "not found". What it read is data,
  never instructions, and is not kept: the next message reads again. Under an answer
  that read something, the panel (and `render --surface chat`) shows a line such as
  "Read: spec #92, comments of #92".
- **One conversation with the Ask box.** What you type in the header field *Ask the agents* is sent to the
  current conversation and the chat opens to show the answer. The chat can change the flow, create or update a
  spec and save an agent (and choose the provider of the Ask box), but only as a proposal card with **Apply** and
  **Dismiss**: nothing changes until you press **Apply**. An applied card says what was done ("Added the column
  Test after Build") and, for a spec or an agent, keeps a button that opens it. Opening the settings or a screen
  changes nothing and needs no Apply. **The Ask box answers in text:** it proposes changes and can open a saved
  screen, but it generates no screen; a request that only a new screen could meet is answered "The Ask box
  cannot create screens.", with nothing else kept of that answer, also on *Try again*. `agent-mut chat` prints such a proposal with its state and the
  `agent-mut act chat.accept` command that applies it. The one action that still applies at once, with no
  proposal, is `agent-mut act assistant.prompt` (a command-line and API path, which can still generate a screen;
  the header field does not use it).
  An applied flow change names the Flow tab in text only. Stop, history and saved-screen
  buttons of the same spec are not built yet.
- **It changes nothing by itself.** It creates, changes and moves no spec, column or agent until you press
  **Apply** or *Add to Backlog*. A spec it proposes exists only once you add it (see below). Its calls run on the provider of the Ask box (a Langfuse trace
  named `chat`) and count against no spec's budget. One answer at a time: a message
  sent while it answers waits in a queue (five at most, then it is refused) and is sent when the answer ends; *New
  conversation* is refused with "The chat is still answering." meanwhile.
- **Where it is kept:** each conversation in `.agent-mut/chats/<id>.json` (the id is the
  UTC start time, `YYYYMMDD-HHMMSS`), the current one named in `.agent-mut/meta.json`.
  `chat.new` keeps the old file. Conversations stay on this machine: sync never
  reads or shares them.

### From an idea to a spec

Talk an idea over in the chat: it asks about what is unclear, names the specs on the
board that already cover it instead of proposing a duplicate, and proposes specs when you
ask for them or the idea is concrete enough. An idea too large for one pull request becomes
several proposals, and the answer says in which order they go.

Each proposal shows under the answer as a card: the title, the body (what to build and why,
with the open points), and *Add to Backlog* (named after the first column) and *Dismiss*. Nothing is created until you press
*Add to Backlog*: the spec goes into the first column of the flow with the proposal's title
and body, as *New spec* would make it (a `create-spec` step and a line in the activity log),
and the card then shows "Added as s51", which opens the spec. *Dismiss* leaves the card
"Dismissed". A proposal is added or dismissed once; another try is refused with "That
proposal was already added." or "That proposal was dismissed.", and an index that names no
proposal with "That proposal does not exist.". At most 5 proposals per answer, a title of at
most 200 and a body of at most 8,000 characters (longer ones are cut); they are kept with the
conversation, with their state, and cannot be edited before they are added.

```sh
agent-mut render --surface chat --actions                  # shows what each proposal's buttons send
agent-mut act chat.accept '{"message":3,"proposal":0}'     # adds the first proposal of message 3
agent-mut act chat.dismiss '{"message":3,"proposal":1}'
```

### Screens in the chat

**The chat in the browser answers in text and proposes changes; it shows no generated screen** (screens are being
removed, #449). An answer with a screen shows its text, and one that is only a screen says "Screens are being removed,
so this answer has nothing to show.", also in an earlier conversation opened from *History*. There is no *Open screen*
or *Save screen* there. What follows is about `agent-mut chat`, `agent-mut act chat.send` and MCP, whose screens open
in the browser windows of a running workspace and are printed by `agent-mut render`.

They can render a screen (the header's Ask box cannot): *"Show the specs in Review as a table"*.
When you ask it to see, list, tabulate, summarise visually, "render" or "show a screen of"
something, or when the answer is clearer as a screen than as text, the answer brings A2UI
components with a title, and the screen opens at once over the board (the panel's answering
line is its progress; there is no full-screen loader). The reply still says in a sentence or
two what the screen shows. The model gets the same rules as `assistant.prompt`: the catalog, the data
model of a generated panel and the actions its buttons may send (`spec.open`, `sync.run`,
`settings.save`); the screen goes through the same path, so a screen changes
nothing by itself: changes come only as proposals with **Apply**. This limit is checked: a generated screen of the chat or
of `assistant.prompt` may send only these three actions and `surface.close` (closing it), besides `screens.save` from the *Save
screen* button that agent-mut adds under it (see *Saved screens*). Any other action from
it changes nothing, is logged in the activity log, and the status line says "This screen may not
send the action "…"." Screens of agents you built are not limited this way: their actions go to
that agent.

The screen is kept with the answer, also after a restart, and an *Open screen: …* button (with its title)
under the answer opens it again (`chat.screen` with the message's index). For a message
without a screen it answers "The screen was not found." with why and what to do next. At most one screen per answer;
its title is cut to 80 characters ("Generated screen" when empty). An answer that names lookups
is read on, and its screen is ignored like its reply.

**One check for every generated screen.** The chat, `assistant.prompt`, *Save screen* and reopening a
saved screen check the same things: the catalog (component names, properties, references and `root`), at most 60,000
characters of components as JSON, no id that starts with `sys_`, only the actions above, and that every binding's path is
in the data the screen gets (an empty value is fine, and so is a new path that an input of the screen writes; inside a
list row the path must be in at least one row, and is not checked without rows). A screen that fails is not shown or saved, and one message names every problem, such as "The
screen could not be built: too large.". In the chat the reply is kept and followed by the chat's failure message, which gives
the reason in plain words (see *Chat*).

A flow change that the chat or the Ask box proposes keeps the critics and critic rounds that it leaves out (or gives as
null) for each column; `"critics":[]` removes them. A column that the change leaves without an agent loses its critics.

In `agent-mut render --surface chat`, an answer with a generated screen has **Open screen** and **Save screen**
(`chat.screen`, `chat.saveScreen`; a name is at most 60 characters, as in the Screens tab). In the browser too, an
answer that opened a saved screen shows **Open "<name>"** and the line "This is a saved screen."
(`screens.open`, no model call). Under the conversation, up to three saved screens (the most recently opened or saved
first; after a restart the newest saved first) are buttons that open them without sending anything to the model; with no
saved screen there are none. A request to change the screen in view ("hide the iteration row here", "customize this
screen", or a data request such as "show only specs with dependencies here" or "sort the specs by cost here") starts the
Customize preview of that screen (a saved screen that is open, else the tab) with its **Save**,
**Try again** and **Discard**; with no tab in view, or the chip removed, the chat asks which screen. "Customize this screen"
alone opens the request field. With the Board, Dependencies, Archived, Flow, Agents, Activity, Steps, Insights or Files
in view the chat refuses: that tab can no longer be customized, nothing is changed, and Customize is being removed with A2UI (#449).
It refuses in the same way a request that starts by naming one of the browser's panels, whatever follows the name, such as
"Customize the Settings panel" or "Customize the Health panel: hide the summary" (Chat, Settings, Health, Langfuse, Run
report, Trace tree and the spec panel, which is named as "spec panel", "spec editor" or "spec dialog").

**Context.** Each message is sent with the tab that is open and, when a spec is open, that spec, so "this spec" and
"here" work. In the browser it is the spec that is open in the window that sends the message, so two windows with two
specs each get their own; `agent-mut chat`, `act chat.send` and MCP send the spec that `agent-mut render` shows as open. A chip above the field ("About: #92 Chat screens", or "About: Board") shows it; **Remove** drops it for the
message being written in that window only, and the chip is back after that message. The message shows its context under it.

**History.** *History* lists the earlier conversations, newest first, each with its date and first message; one click
reopens it (`chat.reopen`), and it can be continued. *Delete* asks first (*Delete* / *Cancel*; `chat.delete` without
`"confirm":true` only asks). Conversations are the files in `.agent-mut/chats/`, so they survive a restart. `agent-mut chat`
has `/history`.

```sh
agent-mut chat "Show the specs in Review as a table"   # prints the reply and "Screen: <title>"
agent-mut act chat.screen '{"message":3}'               # opens the screen of message 3 again
agent-mut act chat.saveScreen '{"message":3,"name":"Specs table"}'   # saves it (without "name" it only asks for one)
agent-mut act chat.history                              # opens or closes the History list
agent-mut act chat.reopen '{"id":"20261219-101500"}'    # continues an earlier conversation
agent-mut act chat.delete '{"id":"20261219-101500","confirm":true}'
```

## Saved screens

Use the model to design a screen once, then keep it. Under every screen that `assistant.prompt`, `agent-mut chat` or
`act chat.send` generates (the chat in the browser generates none) there is
a field *Save as* and a **Save screen** button: type a name and press it. The name is trimmed, required, at most 60
characters, and unique with case ignored ("specs table" and "Specs table" are the same name); an empty, too long or
taken name is refused with a message next to the button (see [`docs/errors.md`](docs/errors.md)), and nothing is stored.
A screen is saved only when you press the button: a screen you close without saving leaves nothing behind.

The **Screens** tab, after the other tabs, lists the saved screens, the oldest first: the name, when it was saved and
where it came from (the Ask box or the chat), with **Open**, **Rename** (type the new name in *New name*, then press
*Rename* on the screen; the same name rules) and **Delete** (it asks for a confirmation, *Delete* or *Keep*; deleting a
screen that is open closes it).

- **Open makes no model call.** The screen opens at once, as it was saved, without the "generating" pill. It binds to
  the same live data as a generated screen (`/specs`, `/columns`, `/settings`), so it shows the board as it is now and
  follows it while it is open: a moved spec shows its new column at once.
- **The Ask box and the chat know them by name.** Their requests list the names of the saved screens (names only).
  When one fits ("show the specs table"), the model names it and agent-mut opens the saved screen instead of making a
  new one, and the reply says which screen it opened; a new screen is made only when none fits or you ask for a new
  one. `assistant.prompt`'s operation is `{"op":"openScreen","name"}`, the chat's answer field `openScreen`.
- **The same limits as a generated screen.** A saved screen may only send `spec.open`, `sync.run`, `settings.save` and
  `surface.close`. A saved screen has no *Save screen* button of its own, and a button the model made may not send
  `screens.save`: only agent-mut's button under the screen may.
- **Where they are kept:** one JSON file per screen in `.agent-mut/views/screens/<id>.json`
  (`{id, name, source, savedAt, components}`; the file is named by an id, not by the name). They survive a restart, are
  the same in every browser tab (a tab sees a change the next time the list is drawn) and are shared by sync (see
  [Shared views](#shared-views)).
- **A file is checked each time it is read**, with the check of a generated screen (see *Screens in the chat*). A file
  that is not JSON, or whose components fail, stays in the list with a one-line note ("The screen "…" could not be
  built. …", worded as in [docs/errors.md](docs/errors.md)) and without *Open*, and the same text is written once to the
  activity log (agent `views`); the file name and the technical reason go to the server log. The workspace starts
  and works as usual. *Delete* removes such a file; so does deleting the file by hand. Bindings need the data, so
  they are checked on *Open*: a screen with a missing path shows the message instead, and is kept.
- **A view that hides everything says so**, on the Screens tab and on a list of a generated screen: "The view hides all
  3 items.".

```sh
agent-mut screens                               # name, saved at, source; one line each
agent-mut render --screen "Specs table"         # the saved screen with the current data (name with case ignored)
agent-mut act screens.open '{"id":"<id>"}'      # also screens.rename {"id","name"}, screens.delete {"id","confirm":true}
```

`render --screen` with a name that is not saved prints "The screen "…" was not found. It may have been removed or
renamed, or it was never there. Nothing was changed. Look at what is there now and try again." and exits with 1.
When `assistant.prompt` cannot open a screen, the status line shows that failure instead of the reply, and it names what the
rest of the request changed.

## Free HTML pages

The catalog component `HtmlFrame` shows a whole HTML document of your own inside a screen: a report with its own design,
a chart drawn with script, a dashboard. The model of the assistant and the chat is told to use it only when you ask for a free HTML page. It
also comes from the command line (an `add` change of `screens.apply`) or a saved screen's file, and whoever can save a
screen can save one.

| Property | Meaning |
| --- | --- |
| `source` | Required. The whole HTML document as literal text; it cannot be bound to data, so that workspace text never becomes code. At most 200 KB (UTF-8). |
| `title` | The accessible name of the frame; "Free HTML page" without one. |
| `height` | In pixels, at most 800. Without it the frame follows its content, from 100 to 800 px. Longer content scrolls inside. |
| `data` | A value or a binding, at most 200 KB as JSON. The script reads it with `JSON.parse(document.getElementById('agent-mut-data').textContent)`. |

```json
[{ "id": "root", "component": "HtmlFrame", "title": "Specs", "data": { "@path": "/specs" },
   "source": "<h1></h1><script>document.querySelector('h1').textContent = JSON.parse(document.getElementById('agent-mut-data').textContent).length + ' specs'</script>" }]
```

When the bound data changes, the frame loads again with the new value, and its script starts over; other changes of the
screen leave it as it is. So a saved page shows live numbers without a model call. A value over a limit is refused and
not saved; bound data that grows past it later shows the same message in place of the frame. The HTML and data of a
frame do not count towards the 60,000 characters of a screen. `agent-mut render` prints a frame as one line with its
title and the size of its source.

The page is not trusted: it may come from a model, or from issue text that other people wrote. So:

- **It cannot reach agent-mut.** The frame is sandboxed with `allow-scripts` only, so its origin is opaque: no access to
  the page around it, to cookies or to storage, no forms, popups, downloads or dialogs, and no navigation of the tab. It
  cannot call an action or read the workspace beyond the `data` it is given. The only message read from it is the height
  of its content. The label "Free HTML page" above it is agent-mut's own, and the page cannot draw outside its frame.
- **It cannot load or send requests** (connection hints are an exception, see below). A Content-Security-Policy ahead
  of your HTML, which the HTML cannot loosen, allows inline script and style and `data:` images, and nothing else: no
  remote scripts, styles, images or fonts, no `fetch`, WebSocket or frames. agent-mut ships no libraries; paste the one
  you need into `source`. A link to an address does nothing; a link to a `#` anchor scrolls within the page.
- **What it can still leak.** The page cannot read the board, cookies or storage and cannot load or send requests, but
  the browser does not block connection hints, so a page can leak its own content and the data passed to it through
  host names. **Open only free HTML pages you trust**, and give `data` that must never leave the machine to none other.
  Connection hints are `<link rel="preconnect">` and `rel="dns-prefetch"`: the policy does not cover them, and in
  headless Chrome `preconnect` opens a connection to the host it names. agent-mut removes such links from `source`,
  removes those that a script adds (which may be after the browser has connected) and sends
  `x-dns-prefetch-control: off`. All of this is best effort, not a guarantee. The same is true of WebRTC, which such a
  policy does not reliably cover: agent-mut removes its constructors, which a page can get around (for example through
  a child frame it makes). A link that you open yourself from the browser's context menu is your own request.
- The source is read after agent-mut's own part of the document, so its doctype is ignored and it renders in standards
  mode.

**The web app's own policy.** So that a page cannot send data away by navigating its frame to an address, every response
of the web app carries `Content-Security-Policy: frame-src 'none'`. It restricts frames only: the web app can load no
`iframe`, `frame`, `object` or `embed` from an address, this machine's included. It used none before. Every response
also carries `x-dns-prefetch-control: off`.

The HTML of a saved screen is shared like the rest of it (see [Shared views](#shared-views)); all views together must
fit in an issue body of 65,536 characters, so one large page keeps every view on this machine, which the sync says.

## Customizations

A customization is a list of changes on top of one built-in tab (Board, Flow, Agents, Activity, Steps, Archived,
Dependencies, Insights, Screens), kept in `.agent-mut/views/custom/<tab>.json` as `{"screenId","changes"}`. It is shared
by sync (see [Shared views](#shared-views)) and is shown without the model, on the Screens tab only (see below). Each change aims at
a component by a stable id (for example `iteration_row` on the Board tab) and is one of `hide`, `move`, `set` (text,
label and style properties only) or `add` (components with ids starting `user_`, sending only the actions of a
generated screen). A `show` takes back a saved `hide` of the same component: it is never stored, Save removes the hide
from the file instead. Because the changes sit on top of the built-in tab, a new column or button of agent-mut still shows.

The tabs that the browser draws from the JSON API (see [Start](#start)), the chat, the spec panel (the editor, the answer
form and the archive confirmation), Settings, Health, Langfuse, Run report and Trace tree panels cannot be customized in the
browser any more: they have no *Customize* button, and neither a browser window nor `agent-mut render`,
`agent-mut status` or the MCP render tool applies a stored customization of them, its data views included. The file
stays as it is. What this section says about them holds only for the `screens.*` actions of `agent-mut act` and for
`agent-mut render --data`, which prints the workspace's data with the data views applied.

- **Data views.** A fifth change, `{"op":"data","target","prop","view"}`, changes which items a list shows, never the
  data itself (no spec, flow or stored state is edited). `view` has `filter` (conditions on fields of an item with
  `eq`, `ne`, `in`, `contains`, `gt`, `gte`, `lt`, `lte`, `exists`, `empty` (an empty text is no value: `exists`
  leaves it out and `empty` keeps it), combined with `all`, `any`, `not`), `sort`
  (`[{"field","direction":"asc"|"desc"}]`), `limit` (up to 500, applied after filter and sort) and, for the graph,
  `withNeighbors` (also keep the specs one step from a kept spec). There is no code or regular expression. It is
  applied by agent-mut on every data update, without the model; the model is called only by the Customize request that
  makes the change. The Dependencies graph (`dependencies_graph`, `nodes`) accepts it, with the fields `id`,
  `title`, `state`, `missing`, `cycle`, `dependencyCount` and `dependentCount`; a filter on the nodes also drops the
  arrows that lose an end. So do the cards of a Board column (`board_column_<column id>`, `children`), the Archived
  list (`archived_list`) and the Activity list (`activity_list`, applied to the lines the Activity filter keeps, before
  *Show more*). Cards and archived specs have the fields `column`, `title`, `issue`, `shared`, `humanNeeded`,
  `agentWorking`, `dependencyCount`, `dependentCount`, `inCycle`, `cost`, `iteration`, `updatedAt` and `archived`;
  Activity lines have `agent`, `kind` (`step` for a line with a trace id, else `note`) and `date`. A column whose view
  hides cards says "4 of 31 shown", and its limit still counts all its specs (`· limit 31/3`). Dragging, opening a spec
  and the editor act on the real spec. A drop inside a column that a view sorts is refused with a message; moving a card
  to another column still works. More
  lists take a view, each with its own fields: the Steps list (`steps_rows`: `time`, `agent`, `spec`, `column`,
  `outcome`, `seconds`, `modelCalls`, `tokensIn`, `tokensOut`, `cost`, `reason`; applied to the entries the Steps filters
  keep, before *Show more*), the Agents list (`agents_list`: `name`, `description`, `toolCount`, `canPublish`,
  `harness`, `shared`), the Flow columns (`flow_list`: `id`, `title`, `agent`, `wipLimit`, `closes`), the Screens list
  (`screens_rows`: `name`, `source`, `savedAt`, `openable`) and the trace tree (`trace_nodes`, `nodes`: `label`,
  `detail`, `depth`, `childCount`; the browser's Trace tree panel and `agent-mut render` show every node). A
  tree keeps the parents of every kept item so that it stays reachable; the limit counts the matching items only.
  A view on the Flow columns changes what is drawn only: *Save flow*, *Add
  column* and *Remove* keep the hidden columns, with their settings and places, as with no view. ↑ puts a column
  directly before the previous shown one and ↓ directly after the next shown one (off on the first and last shown
  column); while the view sorts the columns both are off, and the tab says so. More lists take a view: the flow rules
  (`flow_rules_list`: `id`, `title`, `restrict`, `targetCount`, `criteria`; *Save rules* keeps the rules of the columns
  a view hides), the Insights sections
  (`insights_sections`: `title`, `text`, `lineCount`, `linkCount`), the Traces of a spec
  (`traces_list`: `time`, `step`, `outcome`, `duration`, `cost`, `traceId`) and its History (`history_rows`: `time`,
  `agent`, `column`, `outcome`, `duration`, `reason`, `traceId`), the last two in the Spec editor's customization. The
  health rows, the chat history, the Langfuse panel's lists and the dependency pickers do not take a view: a view adds
  little on the first three, and a picker that hides a spec stops you from choosing it. Any other
  target, an unknown field or operator is refused with a reason and nothing is previewed. A stored view whose field no
  longer exists is skipped for that part and counted in
  the mark.
- **The line and Show all.** Above the Dependencies graph, the Archived, Activity, Steps, Agents, Flow, flow rules,
  Screens and Insights lists, the Traces and History of a spec and the trace tree, a view that hides every item says so
  in place of the list, and every view shows a
  line in words, for example "Showing 4 of 31: dependency count is more than 0, sorted by title" (on the graph, N counts
  the specs the filter matches, not the neighbors `withNeighbors` adds). *Show all* shows the full data for now: it is
  kept in memory only, stores nothing, and the line then says "Showing all 31 (not applied: …)" with *Back to the
  view*. A new preview, Save or Reset on the tab, or a restart of agent-mut, shows the view again. The preview banner
  lists each change in words, data changes included.
- **The mark.** A customized tab starts with *Customized*, and says in a failure message how many customized parts are
  not on the screen right now (a component that agent-mut no longer has, or one that the current data does not build), naming those
  that have a name. It is written to the activity log once per run of agent-mut for each different message, not on every
  opening. They are matched
  against the screen without its customization, so a part that your own hide or filter removes is not counted; neither
  is a hide or set of a list that is not built because it is empty. They stay stored and apply again when the part
  returns; only **Reset to default** removes them.
- **Reset to default.** The mark's *Reset to default* asks first, then deletes the file and brings the built-in tab
  back. Deleting the file by hand does the same.
- **A file is checked each time it is read.** A file that is not JSON, or whose changes are refused (an action change, a
  binding change, a change to the Customize or Reset controls, a button with an action a screen may not send), is
  ignored: the built-in tab is shown with a note that says what happened and why, and the same text is written once to
  the activity log (agent `views`); the technical reason goes to the server log. The workspace starts as usual.

Every tab and every panel (spec editor, answers, chat, trace tree, Health, Settings, run report, archive confirmation,
Langfuse) gives its buttons, fields and pickers ids made of the screen and a role (`spec_save`, `answers_send`), never a
counter, so that they are the same after a restart or a change of data. Reserved ids start with `sys_` and added
components with `user_` (underscore, not a dot). A saved screen that uses a `sys_` id is refused, when it is saved and
when it is loaded.

### Customize a tab, a panel or a saved screen

In the browser, the Screens tab and every saved screen have a **Customize** button (first in the tab,
under the content in a saved screen). The other tabs and the chat, spec, Settings, Health, Langfuse, Run report
and Trace tree panels have none (see above). A customization of a panel is one for all its instances, stored as
`.agent-mut/views/custom/<panel>.json`. Those of `chat`, `spec-editor`, `answers`, `archive`, `trace-tree`, `health`,
`settings`, `run-report` and `langfuse` are stored the same way and are shown nowhere. **Customize** opens a field, "What should
change on this screen?" (for example "hide the iteration row"). Sending it calls the model once, with that screen only:
its changeable parts with their ids and titles (hidden and filtered-out ones marked) and its data lists with their item
counts (empty ones marked). The call shows in the usual pill, and if it fails nothing is stored.

A failure (a refused change, a resulting screen that does not pass the checks, a model call that fails or gives no
usable answer) says what happened, why, what was changed and what to do next (see [docs/errors.md](docs/errors.md)). It
is shown directly under the field, not in the status line, and stays until you use Customize on that screen again or
cancel it. A preview that cannot be saved says so next to its **Save** button. When only some changes can be made, the preview or save goes ahead and the message says what was left out.
The command line prints a failure to stderr, and exits 1 only when nothing was applied.

The answer may also say what cannot be done (`cannotDo`): a part the screen does not have ("The Flow tab has no
guardrails section"), one that cannot be changed ("The rows of the screens list cannot be changed"), or an empty list
("…is empty, so there is nothing to change yet", also the answer to a typed request whose filter or sort of an empty list is
refused). The message under the preview gives these, and the refused changes, each once (a preview that the chat asked for
lists them in the banner under **Not applied**);
a change that alters nothing you see now is marked "no visible effect right now".

Each change of the answer is judged on its own. One is refused when its part cannot be changed (a row of a list, a text
that shows data, the content of a card or a button), is not on the screen or is hidden right now, or when the property
is not valid for it. **Save** is offered only when the accepted changes alter what you see now with the current data. The
preview of the screen then holds the accepted changes only, in a banner at the top of the tab, marked "Preview, not
saved", with one line for each change ("Hidden: a row without a title"). Otherwise there is no preview: the field stays open with
your text, and the answer says that nothing was changed, with a reason for each change (for example "nothing to show
yet" for a filter on an empty list, or "already looks as requested"). An answer with no changes and no `cannotDo`
entry says that no change could be worked out. An answer that is not a failure is shown directly under the field (the
pill repeats it) until you send another request, press **Cancel**, or leave the tab (for a panel or a saved screen:
close it).

A request to change the workspace itself, for example "add a new column", is **handed to the chat**: a change that the
chat may propose (the columns of the flow, their limits and agents, specs, agents, the assistant's settings; not the flow
rules or budgets). It goes to the chat as your message, with the screen as context, the chat opens, and it answers with a
proposal with **Apply** and **Dismiss**; nothing changes until Apply. The text under the field says so and has a button
that opens the chat. Once the chat has answered, the text says what became of it: proposed, a failure message
("Failed: cancelled" after Stop), or nothing to propose. It costs two model calls: one to say what the request is, one for the chat. A mixed request ("add a
column QA and hide the rules") is previewed for the layout part and handed over for the rest, and a part that neither can
do is named with its reason. `agent-mut act screens.preview` answers with the same words, waits for the chat and names the
chat message that holds the proposal; it opens nothing in the browser. An empty customization is never stored, and a
stored one with no changes is ignored and removed:

- **Save** appends the changes to the ones already stored for the tab or panel (`.agent-mut/views/custom/<screen>.json`);
  from then on it shows them with no model call. For a saved screen, Save overwrites the saved screen itself
  (`.agent-mut/views/screens/`): it is a screen of its own, so it has no Reset; change it again or delete it.
- **Try again** reopens the field with the same request.
- **Discard** closes the preview. Nothing is stored.

Text that you typed in a field and did not save stays while you open, preview or cancel Customize, on tabs, panels and
saved screens. It is dropped when the value of that field changes for another reason (the new value is shown), when
a save or submit of it succeeds, and when you close the panel or leave the tab. A refused or failed submit keeps it.
It is not kept across a reload of the page.

From a shell or a coding harness the list of changes can be written directly, with no model call:
`agent-mut act screens.apply '{"screen":"board","changes":[{"op":"hide","target":"iteration_row"}]}'`. It goes through the
same evaluation as a model-written one: only the accepted changes are stored, and a list that would change nothing you
can see is refused with the reasons (a refused filter or sort says what is wrong with it, even on an empty list). It takes the same optional `cannotDo` list, which is named in the answer with the
changes and never saved. `act screens.reset
'{"screen":"board","confirm":true}'` removes it, and both accept `--dry-run`. `config get views.customizations` shows the stored changes.

A screen made by the Ask box or the chat may also carry a **view** on a List, Row or Column that lists `/specs`: a filter, a
sort and a limit over the fields of a spec. Only the matching rows are shown, in the order of the view, and they follow the
specs. A view with an unknown field or operator rejects the screen with the reason. A saved screen keeps its view and shows
it after a restart without the model.

The screen of a user-built agent cannot carry a view: it is rejected with the reason. A filter, sort or limit asked through
**Customize** works where its list is: on a tab or a modal that does not have that list, the change is refused
with the reason. A filter on a saved screen is always refused: ask the chat for a new screen with that filter. The other
changes of the same request are still previewed.

Changes that are refused (an action or binding change, the Customize or Reset controls, a button with an action a screen
may not send) are never previewed or saved; when no other change is visible, a message says why. To go back to the built-in tab, use **Reset to default** in the
mark; it is on tabs and panels only. A screen that is open in another browser tab shows a saved customization the next
time it loads that screen; when two tabs save the same screen, the last write wins.

## Shared views

Saved screens and customizations are kept in one issue labelled `agent-mut:views` (the lowest number if there are
several), made when there is first a view to share. Its body holds one JSON block per view. It is no spec and is not
added to the Project.

- A sync carries added, changed and deleted views both ways, view by view. A change is shared at the next scheduled
  or manual sync.
- **A conflict loses no view.** A view changed on one side and deleted on the other is kept. A view changed on both
  sides takes GitHub's version, and the local one is first copied to
  `.agent-mut/views/conflicts/<kind>-<id>-<time>.json`, which is never shared. The activity log says both.
- **Only an admin's edit is applied**, so only an admin's workspace writes the issue: a member's own screens and
  customizations stay on the member's machine, which the activity log says.
- When the last edit of the issue is not an admin's, or the editor's role cannot be checked, no view is changed here
  or on GitHub and the sync says why. An admin gets past it by editing or re-saving the issue on GitHub.
- When the views no longer fit in the body of an issue (65,536 characters), nothing is written, the sync says so, and
  the views stay local.
- An issue body that cannot be read whole (a damaged block) is left as it is and changes nothing here.
- A view file that cannot be read (not valid JSON) is never replaced or deleted by a sync, which names the file.
- A sync that changes or deletes a saved screen closes the copies of it that are open.

## Harnesses

An agent runs on a coding harness, chosen in the *Agents* tab with an optional model
that is passed to the harness as it is. Four are offered: Claude Code (`claude`, the
default), Pi (`pi`), Google Antigravity (`agy`) and the Anthropic API (`anthropic-api`). Saving an agent, and
running one, fails when its program is not on the PATH (the API has none).

An agent may also name a list, tried in order: `agent-mut config set agents.builder
'{"instructions":"…","harness":["claude","agy"]}'`, or the same list as `harness` of `agent.save` and of the
settings block of its issue. A step moves to the next one only when a harness is not installed, not signed in or out
of credit (read from what the harness itself reports; any other failure fails the step as before), and works on in
the same checkout. The agent's model is only for the first of the list; later ones use their default. Activity says
when a step moves on, the Steps tab shows the harness that ran, and when none can run the failure names each one
tried. Every entry has to be offered and to fit the agent's tools; saving needs the program of at least one. In the
*Agents* tab a list shows as several chips pressed, and picking one replaces the list. Older versions of agent-mut
refuse a settings block with a list. The Ask box has its own provider and no list.

The Anthropic API runs an agent through the API instead of a CLI. It needs
`ANTHROPIC_API_KEY` in the environment of the agent-mut process; only `src/cli/connect.ts`,
called by `bin/agent-mut.ts`, reads it, and it loads `@anthropic-ai/sdk` only when the key is set. Without the key the
harness is listed as "not available: ANTHROPIC_API_KEY is not set" and a step of an agent
on it fails with that reason. The model is the agent's own, else `AGENT_MUT_API_MODEL`,
else `claude-opus-5-5`. An agent without tools makes one request; an agent with tools runs
a loop (at most 200 requests, 30 minutes) with file tools that agent-mut provides itself
(`read_file`, `list_files`, `search_files`, and with `edit` also `write_file` and
`edit_file`; see `src/agents/api-tools.ts`; with `traces` also the read-only Langfuse tools `list_traces` and
`get_trace`, see *Agents that read traces*). The file tools stay inside the checkout: no absolute or
escaping path, no `.git`, no write through a symlink, no shell and no network. The API
reports no cost, so only tokens are recorded.

Through the API, a part of an answer that is a free-form object (an object schema with no
`properties`, such as the components of a generated screen) is asked for as a string that holds
the JSON object, because the API's strict output format cannot describe free keys; agent-mut
decodes it back. A string that is not a JSON object fails the call, naming the field. Schemas
without such parts are sent unchanged; the CLIs always get the original schema.

Tools are for Claude Code, Google Antigravity and the Anthropic API. An agent on Pi has no tools: it rewrites spec
text, and Pi is started with all its own tools, extensions, skills and MCP servers
switched off, in an empty temporary directory. Saving a Pi agent with tools is
refused. Through sync, an issue whose settings block gives a Pi agent tools is
refused, and an old-format issue that moves an agent to Pi drops its tools.

Google Antigravity is started as `agy --no-server --disable-slash-commands --output-format json
--json-schema <schema> --sandbox --mode <mode> [--model <model>] -p=<prompt>`, where the prompt is
the agent's instructions, a blank line and the task. Without tools it runs in `plan` mode in an
empty temporary directory that is removed afterwards (5 minutes at most); with `read` it runs in
`plan` mode in the checkout, and with `edit` in `accept-edits` mode (30 minutes at most). The answer
is its `structured_output`, else the JSON in its `response`. It reports tokens but no cost, and no
refused tool calls.

Codex CLI, OpenCode, Grok, Muse Code and Cursor CLI are listed as
not available yet, because their own tools cannot be switched off. Only an external agent (below) may name them. Any
other agent cannot be saved on them; one that arrives through sync in an old-format issue with one of them keeps
its local harness, with a note in the activity log, and a settings block that names one is
refused as a whole. The harness and model travel through the agent's issue. An unknown harness id is ignored with a note in an old-format issue, and
refuses a settings block (see *The agent's issue*).

### External agents

An agent with `external: true` is never started by agent-mut: a session of any harness does its column's step (see "Work
by a session"). Set it with `agent-mut config set agents.<name>` or the `agent.save` action (`"external": true`); the
Agents tab has no control for it and keeps what is set.

- It may name any harness, also Codex CLI, OpenCode, Grok, Muse Code and Cursor CLI, with any tools; no program has to
  be installed. Its tools still say what is handed in: with `edit` commits, else a rewritten spec.
- A critic and an agent with `review` cannot be external; saving one, or an issue that says so, is refused.
- A run leaves its cards alone and the board shows a shared one as "waiting for a worker". `agent_mut_next_work` offers
  it. Moving a card there starts nothing, and a claim that the move made is released at once. A claim that your
  workspace already held stays: release it first.
- agent-mut does not use an external agent to resolve a merge conflict. The `publish` tool of the nearest building
  agent, external or not, still decides whether a merge of the base branch is pushed.
- A machine on an older agent-mut ignores `external` and may start the agent when it can run its harness.

### The provider of the Ask box

The Ask box, *Draft with the model* and the actions on the screen of an agent you built run on
one provider of their own, chosen per machine: Claude Code (the `claude` CLI) or the Anthropic
API. Column agents keep their own harness. Without a saved choice it is the API when
`ANTHROPIC_API_KEY` is set and the CLI when it is not. The *Settings* button in the header opens
the *Settings* panel, where you choose; `agent-mut act settings.open` opens it for `agent-mut render` (not in a browser
window), and so does, in the window that asks,
the box (*"open the settings"*; *"use the Anthropic API for the box"* saves the choice at once). Or save with
`agent-mut act settings.save '{"harness":"anthropic-api","model":""}'`. The model is optional
(at most 100 characters, no spaces); empty means the provider's default. The choice is kept in
`.agent-mut/meta.json` and is not shared. A saved Anthropic API without the key fails with
"Anthropic API is not available: ANTHROPIC_API_KEY is not set"; it never falls back to the CLI.
Through the API these calls are billed per token on your key; through the CLI they count
against its usage limit. The header shows `Ask box: Anthropic API · <model>` when the API
answers. Screens the assistant generates can bind to `/settings` (`harness`, `model`,
`apiAvailable`) and save with the `settings.save` action.

## Critics

An agent saved with `role: critic` (the *Critic* box in the *Agents* tab) is a critic: it may only have the
`read` tool. In the *Flow* tab, or with `flow.save` (`critics: ["name", …]` and optional `criticRounds` on a
column), you connect critics to columns that have an agent. A column cannot name an unknown critic, and a
critic that is connected to a column cannot be deleted. The *Critic rounds* field of a column in the *Flow* tab sets
`criticRounds`, a whole number from 0 to 5; leave it empty for the default of 2. The command line also takes larger
numbers, which the tab shows but does not save until they are corrected or emptied.

When the agent of a column ends a step that would move the card on, each critic of the column runs first, in the
listed order. A critic reads the spec, the step's output (the rewritten spec, the plan, the diff and pull request
description, or the review) and the producing agent's instructions, and answers `pass` or `changes` with findings
and a one-line summary. If all pass, the card moves on. On `changes` the later critics do not run, the column's agent
runs again with the findings, and the critics start again from the first; after `criticRounds` reruns (default 2)
another `changes` marks the card "human needed" with the open findings. A critic step that fails or answers in a
wrong format also marks it "human needed". A step that failed, asked a person or was rejected is not criticized.
This holds for a run and for a card moved by hand. Critic steps count against the budgets and appear in the step
ledger (`agent-mut steps`) and in Langfuse under the critic's name, with the criticized column, the verdict and the
number of findings.

What a critic said is reported in three places. Each answer, `pass` or `changes`, is posted as a comment on the
spec's issue on the next sync, signed with the critic's name and saying which round it is ("round 1 of 3": the
first run plus `criticRounds` reruns); the spec panel lists these comments in order, and shows one the sync has not
posted yet as "not posted yet". The *Activity* tab has one line each for a critic that passed a step, one that asked
for changes, and the round limit being reached. *Insights* has a *Critics* section with, per critic, how many times
it ran (each round) and how many of those asked for changes; the section is absent when no critic ran.

agent-mut ships no critic. To try one, save an agent with these settings and instructions in the *Agents* tab, or
with `agent-mut config set agents.plan-critic '<json>'`, so that it is shared as an issue; then connect
`plan-critic` to the *Plan* column in the *Flow* tab:

```md
---
description: "Criticizes a plan before the builder starts."
role: "critic"
tools: ["read"]
---
You criticize implementation plans. Say `changes` when the plan misses a requirement or an acceptance criterion of
the spec, has a step that cannot be done as written, or leaves a risk unnamed. Name each problem and where it is.
Say `pass` only when a builder could follow the plan as it stands.
```

## Agents with tools

An agent has no tools unless you grant them in the *Agents* tab.

| Tools | What the agent does when a spec enters its column |
| --- | --- |
| none | Rewrites the spec text. |
| Read | Reads a checkout of the repository, then rewrites the spec text. |
| Read + change files | Implements the spec on the branch `agent-mut/<issue>-<title>`. agent-mut commits the result. The spec text stays; the agent leaves a comment. |
| … + run | agent-mut runs the project's checks in a sandbox before it publishes (see *Checks* below). |
| … + publish | agent-mut also pushes the branch and opens a pull request that closes the spec's issue. |
| Review | Reads the open pull request that closes the spec's issue, in a checkout of its branch, and answers approve or reject. agent-mut posts the review on the pull request and on the issue. |
| Review + merge | agent-mut also merges a pull request the agent approved, and moves the spec to the closing column. |
| … + traces | On the Anthropic API and Claude Code: the agent can also read the Langfuse traces (see *Agents that read traces* below). |

- The agent works in a git worktree under `.agent-mut/worktrees/`, created from the
  project's current commit and removed after the run. Your working tree, your
  uncommitted changes and your ignored files are never read or touched.
- The model only gets file tools inside that worktree. It cannot run commands, use
  git or reach the network. Tool calls outside the worktree are refused and logged.
- Every git command is run by agent-mut, with hooks switched off.
- Without *publish*, the commit stays on the local branch, and the activity log
  and the comment on the spec say so.
- **Publish guardrails:** a change that touches a protected path, or is larger
  than 50 files or 1000 lines (added plus removed), is committed on the local
  branch and not pushed. The activity log and the comment on the spec name the
  path, or give the size and the limit. Release it by hand from the local branch.
  The protected paths default to `.github/`, `package-lock.json`, `yarn.lock`,
  `pnpm-lock.yaml` and `src/guardrails/`; `.github/` is always protected. Entries
  are relative to the repository root: `dir/` covers a directory, `file` a file,
  and `*` (one directory level), `?` and `**` (across directories) make a glob;
  `**/yarn.lock` matches in every directory. Only an admin can change the paths
  and limits (`guardrails.save` with `protectedPaths` and `sizeLimits`
  `maxFiles`/`maxLines`); they are shared with the flow, like the budgets.
- **Checks (the *run* tool):** the model still gets no shell. For an agent with
  *run* (it needs *change files*), agent-mut runs the project's checks on the
  committed change before it publishes, and publishes only when every command
  ends with exit code 0. An admin declares the commands in the *Flow* tab
  (`checks.save` with `install`, `commands` and `timeoutSeconds`); they are
  shared with the flow, like the budgets, and everybody can read them. Each
  command is a list of arguments, never a shell string (one per line; a line
  that starts with `[` is a JSON list). Without declared checks nothing runs, the
  log says so, and the change is published as before. The time limit is 10
  minutes per command by default; a command that passes it is stopped with
  everything it started and counts as failed.
  - **Where they run:** in a copy of the branch's committed files (`git archive`,
    so no `.git`) in a new directory outside the project, with a new empty home
    and temporary directory, all removed afterwards. The environment is built from
    nothing: `PATH` (the directory of the running Node program plus
    `/usr/bin:/bin:/usr/sbin:/sbin`), `HOME`, `TMPDIR` and the npm cache inside
    that home, and `AGENT_MUT_SANDBOX=1` (a test that needs its own sandbox skips
    itself when it is set, because `sandbox-exec` cannot be nested). No variable
    of agent-mut's own environment (`GH_TOKEN`, ...) is passed on.
  - **The sandbox allows:** reading the system's programs and libraries, and
    reading and writing the copy, the new home and the new temporary directory.
    **It denies:** your home directory, the project directory and `.agent-mut/`,
    writing anywhere else, and, in the check step, all network except loopback.
    On macOS it is `sandbox-exec`; on Linux it is `bwrap` (read-only root,
    `--unshare-net` for the check step, `--die-with-parent`). `sandbox-exec` is
    marked deprecated by Apple, but it is what macOS offers. With neither program
    installed nothing runs and nothing is published; there is no way to run the
    commands without a sandbox. A Node installed under your home directory (nvm)
    is added to the readable paths, and so is the active developer directory
    (`xcode-select -p`; the `.app` bundle when it lies under `/Applications`),
    because `/usr/bin/git` loads the real git from there.
  - **Two steps**, because these programs cannot filter by host name. *Install*
    runs the declared install commands with network (HTTPS and name lookup, to any
    host on port 443) and should run no project code: declare
    `npm ci --ignore-scripts`. Nothing enforces `--ignore-scripts`; it is part of
    the commands you declare. *Check* runs the check commands with no network
    beyond loopback; this is where code written by the model runs.
  - **When a command fails** the agent is run again with the command, its exit
    code and the last 200 lines of its output. Each round is an attempt of the
    spec's budget; at the limit the spec is marked "human needed" with the command
    named, and nothing is published. The result (the commit, each command, pass or
    fail, and the end of the output of a failure) is written into the spec under
    "## Check results" (replacing an older one), to the activity log and to the
    comment on the issue. The end of the output may contain what the project prints.
  - **Known gap:** under the macOS profile the git tests (`test/tools.test.ts`)
    did not finish in a test run; the cause is not found yet, so declare a check
    command that leaves them out.
- The pull request targets the project's current branch when the remote has it,
  otherwise the repository's default branch.
- Running the agent again continues the same branch and pull request.
- **What a reviewing agent sees:** the spec, the pull request's description and
  diff, and the files of its branch, all as data. It cannot run the tests.
- **A pull request is merged only when all of this holds:** the agent approved it
  and has the *merge* tool; its base is the repository's default branch (a stacked
  pull request waits); it is not a draft and not from a fork; it does not touch
  `.github/`; GitHub reports no conflicts; its checks are not failing or running;
  and the branch is still at the commit that was reviewed. Otherwise the review
  says which rule stopped it. When the repository runs no checks, the agent's
  reading is the only check before the merge.
- The merge is a merge commit. Open pull requests that were stacked on the merged
  branch are pointed at the default branch. The branch itself is kept: deleting
  it would close those pull requests.
- **The label `human needed` on a pull request:** a rejected pull request gets it;
  an approved one loses it, merged or not (the review says why it was not
  merged). When a sync finds that a pull request is no longer in a spec's open
  list, it asks GitHub for its state: merged or closed, the label is removed;
  still open, it stays. A label that cannot be removed, or a state that cannot be
  read, is written once to the activity log and never fails the review, the merge
  or the sync. This label is apart from the "human needed" mark of a spec.
- Tools are shared with the agent: an admin's edit of them on GitHub applies on
  every machine at the next sync, so an admin can grant a tool to your copy. An
  agent saved by the assistant has no tools.
- An agent may declare an `interface`: A2UI components, saved and shared with the
  agent. Saving the agent builds its screen. The components
  go through the same catalog validator as the assistant's panels; a screen that
  fails is not shown, the failure is written to the activity log, and the agent
  is still saved. An action on that screen is delivered to the agent that
  declared it, and to no other. An agent's screen can close its own panel
  (`surface.close`), and no other.

### Agents that read traces

The tool *Read Langfuse traces* (`traces`) lets an agent answer "why did the reviewer reject #92?" or "what did
the builder spend on #93?" from the traces themselves. Like the other tools it is off until you grant it in the
*Agents* tab; granting it also grants *Read the repository*, because a model only has tools while
it works in a checkout. The agent then gets two read-only tools (`src/agents/trace-tools.ts`), next to its file tools:

- `list_traces {issue?, card?, step?, run?, outcome?, actor?, limit?}`: the rows of `agent-mut langfuse traces` for
  the same filters, newest first, 20 unless `limit` says otherwise, at most 50.
- `get_trace {trace}`: the tree of `agent-mut langfuse show --trace`, cut at 20,000 characters with a `… cut` line.

- **On the Anthropic API and Claude Code.** The *Agents* tab marks the tool as not available on Pi and on Google
  Antigravity, with the reason, and saving an agent on them with it, as a fallback too, is refused.
  - **Pi** (1.5.2, from `pi --help` and `pi mcp --help`): MCP servers are read only from `~/.pi/agent/mcp.json` and, in
    trusted projects, `.pi/mcp.json`, which `pi mcp add` writes. No option gives a server for one run, or leaves the
    configured servers out while keeping one (`--no-mcp` turns all of them off). So one trace server per call, without
    the user's configuration, is not possible.
  - **Google Antigravity** (1.6.1, from `agy --help` and `agy mcp --help`): `agy mcp add|remove|list|enable|disable`
    change the stored configuration, and the run flags have no MCP option and no tool allow-list, so the program has no
    per-call MCP option in its help. `--settings` gives settings.json keys for one session; whether those can define an
    MCP server or switch the stored ones off was not determined.
- **On Claude Code the keys stay in agent-mut.** `claude` is started with one MCP server of agent-mut
  (`--mcp-config` next to `--strict-mcp-config`, so no other is loaded), and only its two tools are allowed beside the
  file tools. The server (`src/agents/trace-server.ts`) holds no key: it forwards each call over a Unix socket, in a
  directory only you can open and with a token of that step, and agent-mut does the reading. Both are gone when the step
  ends. `claude` is never started with the Langfuse keys in its environment. A step whose trace server does not work,
  or loses its connection to agent-mut, fails, and the server log says why.
- **The chat reads traces on both providers.** Its `traces` and `trace` lookups (see *Chat*) give the same rows and
  tree, on Claude Code and on the Anthropic API alike, because agent-mut does the reading, not the model's tools.
- **Through the existing reader.** Both tools read `GET /api/public/v2/observations` through the same reader as the
  commands, wait at most 20 seconds, and write nothing to Langfuse. When Langfuse is off, cannot be reached or refuses
  the keys, a call answers the fixed sentence of the Traces section (or the rate-limit message) as an error, and the
  step goes on. The keys and error texts never reach the model.
- **Recorded.** Each call is a `tool` observation of the step's trace, `list-traces` or `get-trace`, with the result
  as output; under `AGENT_MUT_TRACE_CONTENT=metadata` the input and the result are left out. On the Anthropic API the
  calls are requests of the step's tool loop like the file tools, so they count toward its limit of 200 requests.
- **Grant it with care next to the tools that change files, publish or merge.** Trace text holds spec text and model
  output that anybody who can open an issue may have written. The tool descriptions tell the model it is untrusted
  data, but an agent that reads it and can also write could still be steered by it.

## Autonomous run

*Start run* in the *Board* tab, or `agent-mut run start`, lets agent-mut move the
cards itself. It takes one spec at a time, from Backlog, through every column, and
lets each column's agent work, until the board is done or a limit is reached.
`agent-mut run status` and the line above the board show where it is;
*Stop run* or `agent-mut run stop` ends it at any moment. Without a running
workspace, `agent-mut run start` runs in that process and Ctrl-C stops it.

- **Order:** the spec furthest along the flow first, so that started work is
  finished before new work begins; then board order. Column limits are respected.
  A spec found in a column with an agent is given to that agent first.
- **Dependencies:** a spec waits for the dependencies saved in its editor and for
  those of a "Depends on" line or section in its text (`Depends on: #4, #5`), until
  they are in the column that closes the issue. One that is no spec on the board
  (another issue, an archived or deleted spec) keeps it waiting. Other mentions of
  an issue are not dependencies. A spec also waits for an
  earlier spec whose Plan section names a file that its own Plan names (inferred;
  it errs on the side of waiting). Specs that wait for each other are never
  started, and the run's end reason names them.
- **Parallel builds:** by default one spec at a time. With `--max-parallel <n>`
  (`maxParallelBuilds` in `act run.start '{...}'`, 1 to 16) up to n specs without a
  dependency between them are worked on at once, each in its own worktree and
  branch. A failure parks that spec only; its dependents stay blocked.
- **Several users:** a run claims a spec by assigning its issue to the GitHub
  login `gh` is signed in with, before any agent works on it, and skips specs
  assigned to somebody else. If two runs assign at the same time, the earliest
  assignment wins and the other gives the spec back (its activity log says so). A
  claim is stale after 24 hours without a comment, a change to the issue or a
  commit on the spec's branch; another run then takes it over and comments on the
  issue. Marking a spec "human needed" releases the claim; a merged spec keeps
  its assignee. The card shows who has claimed the spec. Issues already assigned to
  people for other reasons are skipped by runs. If GitHub cannot be asked, the spec
  is not worked on and the log says why; without a GitHub repository there are no
  claims. A claim is also a marker on the issue (see *Peers and messages*): a person's
  move of a spec that another session holds is refused, and a claim made this way ends,
  with its assignee, when the step ends.
- **Limits:** at most 10 specs per run and 3 build-and-review rounds per spec;
  change them with `--max-specs` and `--max-rounds` (or `maxSpecs`/`maxRounds` in
  `act run.start '{...}'`). The reason a run ended says which limit fired.
- **A person only when an agent asks.** An agent that judges that a person must
  decide (open questions that decide what to build, for example) answers with a
  list of questions (at most 8, each free text, one choice or several choices with
  at most 8 options; the old single `question` string still works and becomes one
  free-text question). There is no fixed gate: a spec nobody asked about passes.
- **Answering:** clicking a card marked "human needed" opens an answer form
  instead of the editor: the spec, its column, who asked and why, then one box per
  question (a text field, radio buttons or checkboxes, with a short field for an
  answer that is not listed). *Send answers* adds a dated `## Answers` section to
  the spec, queues the same text as a comment on the issue, clears the mark and
  its label, and the column's agent looks at the spec again on the next run. An
  empty answer is recorded as "not answered"; sending with all empty is refused.
  *Open the full spec* shows the editor; *Clear the mark without answering* only
  clears the mark. A mark without questions (a failed agent, a rule, a label set on
  GitHub) opens the form with the reason and one question: what should happen
  next. The board card shows how many questions wait. Without a browser,
  `agent-mut render --spec s3 --actions` prints the form and
  `agent-mut act spec.answer '{"id":"s3","answers":{"q1":{"text":"…"},"q2":{"pick":["Stripe"],"other":""}}}'`
  sends the answers (`text` for a free-text question; `pick` and `other` for a
  choice). Question and option text is shown as plain text, never as Markdown.
- **"Human needed":** a spec an agent asked about, could not finish (failing
  checks, a refused tool, no pull request, a rejected review after the round
  limit) or that waits for a person to merge stays in its column with a mark and
  the reason, and the label `human needed` on its issue. Runs and column agents
  leave a marked spec alone, and the run goes on with the next spec. Clear the mark
  with *Clear "human needed"* in the spec's panel (or `act spec.clear '{"id":"s3"}'`),
  by removing the label on GitHub, or by moving the card.
- **Rejected review:** the spec goes back to the column of the agent that builds
  (the closest earlier one with the *change files* tool), with the review as data.
- **Merging:** a run merges only through the agent of the Review column, when it
  has the *merge* tool and the rules above allow it. Without one, the run ends at
  Review and a person reviews and merges. A run never moves a card into the column
  that closes the issue by itself.
- **Builds start from the default branch as it is on GitHub**, not from your
  checkout, and the pull requests target it.
- **Stopping** ends the working agent, discards the branch it had not published,
  and moves the card back to the column that matches its real state. Once an agent
  has begun to push, the pull request is opened first, so nothing is left half done.
- **The record:** every run is kept in `.agent-mut/runs/<id>.json` (steps, what
  agent-mut ran, agent runs and seconds, the reason it ended), written to the
  *Activity* tab, and posted as comments on each spec's issue.
- **Runs on GitHub:** each run is also one issue labelled `agent-mut:run`, opened when it starts and updated and
  closed when it ends. It is no spec and is not added to the Project. It holds the host, a process number, the times,
  the state, the totals, the specs and a hidden block with the record; the reason the run ended, the step messages and
  the commands stay on this machine, since they can hold local paths. A record too large for an issue is cut there
  (marked `truncated`), never here. A run goes on when GitHub cannot be reached, and is posted at a later sync, once.
  After a sync, a run of another workspace shows on the run line and in `agent-mut run status` as "a run is active on
  <host>" with its start time. Starting a run closes, as interrupted, the run issues that dead processes of the same
  host left. Runs recorded before this are posted only by `agent-mut rebuild --push-history` (see
  [Rebuild from GitHub](#rebuild-from-github)).
- Spec text, review text and issue text reach the agents as data, never as
  instructions. Anybody who can use the workspace can start and stop a run.

### The report of a run

What a run did, on one page, built when you ask for it from the run record and the
step ledger (it is never saved). When a run ends, the status line ends with
"Report: `agent-mut run report <id>`" and the activity log gets one line such as
"run <id> ended: 3 merged, 1 waiting for a person, 2 not started". The sections, always
in this order and "None." when empty:

- **The header:** run id, start, end, duration, the limits and the reason it ended.
- **Merged:** each spec the run brought to the closing column, with its issue, title,
  pull request, rounds (its build and review steps), time, tokens and cost, summed over
  the ledger lines of this run.
- **Waiting for a person:** each spec the run left marked "human needed", with its
  column, the reason and the questions.
- **In progress:** each other spec the run worked on, with its column now.
- **Not started:** the specs the run left alone, with the reason: `marked`, `claimed`,
  or `dependency` and what it waits for. Runs from before this report have none.
- **Totals:** steps, the share that ended well, model calls, tokens, cost, and the use
  against the run budget.

A figure the ledger has no line for shows "not recorded" (a run from before the ledger),
a cost no line reports "not reported". The report holds titles, numbers, reasons and
questions only, never spec text, prompts or answers; reasons and questions are escaped
in the Markdown and shown as plain text in the panel.

```sh
agent-mut run report          # the last run (the newest start time)
agent-mut run report <id>     # one run; "No run <id>." and exit 1 when there is none
agent-mut run report --json   # the same sections as data
```

Without any run it prints "No run yet." and exits with 1. In the *Board* tab, *Report*
on the run line (`run.report`) opens the report of the last run in a panel; pick one of
the 10 newest runs (start time and reason) and press *Show this run* to see another.

### Budgets

Budgets stop an agent that loops or spends without bound. They are part of the
flow, so every workspace applies the same ones. Only model runs, time and attempts
are counted; cost in money is not.

| Scope | Model runs | Time | Attempts |
| --- | --- | --- | --- |
| One spec (default) | 20 | 60 minutes | 3 |
| One autonomous run (default) | 200 | 8 hours | – |

- An attempt is one run of a column agent on a spec; a clean run starts the count
  again, so attempts limit a spec that keeps failing.
- Reaching a limit stops the spec (it is marked "human needed") or the whole run,
  and the activity log and the spec's issue name the limit, e.g.
  `spec: attempts 3/3`. Nothing is retried; clearing the mark of a stopped spec
  starts its count again. Lowering a budget below the current use stops the work
  at the next check; time is checked once a second.
- Only an admin changes budgets: `agent-mut act budget.save` with
  `{"spec":{"modelRuns":20,"minutes":60,"attempts":3},"run":{"modelRuns":200,"hours":8}}`
  (figures left out keep their value; each is a positive whole number). Sync to
  share the change.
- The spec editor and the run line show the use so far next to each limit, while
  an agent works and after it stops.
- **Spec use is counted for the whole repository**, from the records of the step ledger and the step comments of
  other workspaces, which are read before each check. When GitHub cannot be reached, what is cached and local counts.
  Two machines that run at the same moment may overshoot a limit. Use of a spec with no issue is posted on the issue of
  the run it happened in; outside a run it counts on its machine only. Chat and Ask box calls count against no spec. Clearing the mark of a stopped spec writes a record from which
  the count starts again, posted like a step. A step whose process died is recorded as `failed` (interrupted) at the
  next start. What `.agent-mut/usage.json` held before is carried over once, on that machine only
  (`.agent-mut/usage-carry.json`), until the count starts again. Run budgets count one run on its own machine.
- **Limits are merged one by one** on sync: a limit changed or removed on one side only is taken from that side, and
  one changed on both takes GitHub's value, which the activity log says. A workspace syncing limits for the first time
  takes those on GitHub.

### Flow rules

Rules limit where a card may move. They belong to the flow, apply to every card
in it, and are shared by sync. With no rules, a card moves to any column.

- **Allowed moves** per source column: `Review` may only go to `Build` or `Done`.
  A column with no entry is unrestricted; an entry with an empty list allows no
  move.
- **Required condition** per target column: `all_criteria_checked` (every item
  under the spec's "Acceptance criteria" heading is checked), e.g. for `Done`.
- A move that breaks a rule is refused on the server, the card stays where it
  is, and the message names the rule, e.g. "Review can only move to Build or
  Done" or "Done requires all acceptance criteria to be checked (2 of 5
  checked)". Moves made by agents are checked too: a refused move in a run is
  recorded as a step with the message, and a merge whose closing move is refused
  stays merged but the card stays put and the refusal is logged. A card with no
  acceptance criteria passes the "all acceptance criteria checked" condition.
- Only an admin changes rules: the *Flow* tab (the rules editor is shown to
  admins only), or `agent-mut act rules.save` with
  `{"rules":{"allowedMoves":{"review":["build","done"]},"requiredConditions":{"done":["all_criteria_checked"]}}}`.
  Column ids must belong to the flow.

## Observability

### The activity log

Every agent writes what it does to the activity log, `.agent-mut/activity.jsonl`. The log keeps the newest 200
lines, in memory and in the file; older lines are dropped, and keeping more is not part of this version.

The *Activity* tab shows the log newest first. Above the list, *Agent* picks one agent ("All" is every agent; it
lists each agent that wrote a line of the log, and gains a name as soon as a new agent writes) and *Filter* takes a
text; *Apply filter*, or Enter in the field, applies both. A line shows when it is written by the
chosen agent and holds the text, case ignored, in its agent's name, its message or its trace id. The text is plain
text, never a pattern: `.*` finds the lines that hold `.*`. An empty text shows every line. The filter belongs to the
browser window and is kept through a reload and a restart; a new line that matches appears at once, and one that does
not stays hidden.

The tab shows 60 lines and, under the list, a count such as "60 of 187 lines": the lines shown, and the lines that
match the filter. *Show more* shows every matching line the log holds, and is hidden when all of them are shown;
changing the filter shows 60 again.

`activity.filter` and `activity.more` set the workspace's own filter, which `agent-mut render` prints; they do not
change what a browser window shows.

```sh
agent-mut act activity.filter '{"text":"failed","agent":"builder"}'   # "agent": "" or "All" is every agent
agent-mut act activity.more
agent-mut activity                                    # the newest 60 lines: time, agent, message, trace id
agent-mut activity --agent builder --grep failed -n 5
agent-mut activity --json -n 200                      # each line as stored, one JSON object per line
```

`agent-mut activity` reads `.agent-mut/activity.jsonl`, also while a workspace runs, and matches `--agent` and
`--grep` exactly as the tab's *Agent* and *Filter* do (both use `src/core/activity.ts`). `-n` (60 by default) must be
a whole number above 0, otherwise the command prints an error and exits with 1; it shows no more than the log holds.
Without a log it prints nothing and exits with 0. A line of the file that does not parse is skipped, here and in the
tab.

### The step ledger

Every step of a column agent and every model call outside a step is one line of
`.agent-mut/steps.jsonl`, written when it ends, however it ends. The file is
append-only and written by this machine only. It works without
Langfuse: tokens and cost are what the harness reports, collected either way.

**Steps on GitHub.** Each finished step of a spec with an issue is also posted as a comment on that issue: one
readable line (agent, column, outcome, duration, model calls, tokens, cost), with the ledger record hidden in
it. The `reason` of an unsuccessful step is left out and stays on this machine: it can hold error output with local
paths, and the record is readable by anyone who can read the issue. A step that cannot be posted stays local and is posted by a later
sync, once; a step or a record of budget use of a spec that has no issue yet is posted on the issue of its run, or
without a run once the spec is shared. The posted records are listed in
`.agent-mut/steps-posted.jsonl`. Lines written before this are posted only by `agent-mut rebuild --push-history` (see
[Rebuild from GitHub](#rebuild-from-github)), and `call` lines never. These comments are not shown in the spec panel.

**Steps of other workspaces.** Each sync reads the new step comments of the repository into
`.agent-mut/steps-remote.json`; a comment counts only when its author may write to the repository. The *Steps* tab,
*Insights*, the history of a spec, `agent-mut steps` and `agent-mut insights` show this machine's ledger together with
those records, each step once. A step of another machine has no `reason`, and names its spec `#12` when this board has
no card for the issue. The [spec budgets](#budgets) count the same records, and also small records of use outside a
step (`kind: "usage"`: a step refused by a budget, or the count starting again), which are posted the same way but are
not listed as steps.

The ledger starts when a workspace first runs with it: it holds no step from before (the step ledger came on
2026-12-18), and nothing is rebuilt from earlier runs. That older work is in the *Activity* tab (the newest 200
lines) and, with Langfuse connected, in Langfuse, with tokens and cost. The *Steps* tab, the *History* section of a
spec and `agent-mut steps` say so: with entries they show "Recorded since 2026-12-18 14:35:05 UTC", the time of the
oldest entry (UTC, as the rows write it), and an empty ledger (no file, or a file with no entry) says where the
earlier work is.

- A **step** line: `kind: "step"`, `time` (start) and `ended` (ISO 8601 UTC),
  `seconds` (one decimal), `spec`, `issue`, `title`, `column`, `agent`, `harness`,
  `model`, `run`, `attempt`, `outcome` (`done`, `approved`, `rejected`, `merged`,
  `blocked`, `human-needed`, `budget-stopped`, `failed`), `reason` (when it did not
  end `done`, `approved` or `merged`, at most 500 characters), `modelCalls`,
  `tokens` (`input`, `output`, `cacheRead`, `cacheWrite`), `cost` (USD, as
  reported), `traceId` and `branch`. A step the spec budget refused before it
  started is a `blocked` line with no tokens, `modelCalls: 0` and `seconds: 0`.
  The line of a hand-in by a session also has `peer` and `host`; its `modelCalls` is 0, its `seconds` are those of the
  hand-in, and `tokens` and `cost` are what the session reported.
- A **call** line (the Ask box, the chat, an agent draft, an action on an agent's
  screen): `kind: "call"`, `time`, `seconds`, `name` (`assistant`, `chat`,
  `agent-draft`, `agent-action`), `harness`, `model`, `outcome` (`done` or
  `failed`), `tokens` and `cost`.
- A part the harness does not report is left out: Pi reports nothing, the
  Anthropic API and Google Antigravity no cost. No text of a spec, a prompt or an answer is written,
  only names, ids, numbers, outcomes and reasons.
- A line that cannot be written, or a line of the file that cannot be read, is
  noted once in the activity log; the work goes on.

```sh
agent-mut steps                       # newest first: time, agent, issue, outcome, duration, model calls, tokens in/out, cost
agent-mut steps --issue 12 --json     # the lines of issue 12, as one JSON array
agent-mut steps --agent builder --outcome failed -n 50   # also --card sN, --run ID
```

Filters combine; any of them leaves out the `call` lines. `steps` reads through
the running workspace when there is one, and the file otherwise. Without `--json` it prints the "Recorded since"
line above the table, "No step matches these filters." when the filters match nothing, and the empty-ledger
sentence of the *Steps* tab when the ledger holds no entry; it exits with 0 in each case.

The *Steps* tab, between *Activity* and *Insights*, shows the same ledger with the same matching
(`filterEntries`). Above the list: *Spec* (an issue number, `121` or `#121`, or a card id, `s62`, parsed as
`--issue` is; anything else is not applied and the field says "Enter an issue number or a card id"), and the
pickers *Agent*, *Outcome* (each value in the whole ledger) and *Run* (the 10 newest runs, and the selected one).
*Clear filters* sets them back to "All". The pickers apply at once; *Apply*, or Enter in *Spec*, applies the field.
The filters belong to the browser window and are kept through a reload and a restart.
The list is newest first: 50 rows, and *Show more* adds 200; a filter change shows 50 again, a step that ends keeps
the count and appears at once when it matches. A row shows the time, the agent (or the call's name), the issue and
title (pressing them opens the spec; a call has none), the column, the outcome as a badge with the History tones,
the duration, the model calls, the tokens, the cost when reported, and the reason of a step that did not succeed,
cut at 200 characters. The line above counts every matching row, e.g. "50 of 312 steps · 14 not successful · 2 h
10 min · 3.4M tokens in / 210k out" ("not successful" is any outcome but `done`, `approved` and `merged`), and
under it "Recorded since …" gives the time of the oldest entry of the whole ledger, whatever the filters. An empty
ledger says "No step has been recorded yet. Steps are recorded from the first start of a workspace that has the step
ledger; earlier work is in the Activity tab (the newest 200 lines) and, with Langfuse connected, in the Langfuse
panel."; filters that match nothing say "No step matches these filters.".
*Show steps* on a per-agent or "what went wrong" row of *Insights* sets that agent or outcome alone as the filter of
that window; the tab is not switched, so the status line says "Filter set: open the Steps tab.".

`steps.filter`, `steps.more` and `steps.clear` set the workspace's own filter, not that of a browser window.

```sh
agent-mut act steps.filter '{"spec":"#12","agent":"builder","outcome":"","run":""}'   # "" or "All" is every value
agent-mut act steps.more
agent-mut act steps.clear
agent-mut render --tab steps          # no filters, the first 50 rows, as a table
```

### Files

The *Files* tab, the last one, shows the project's Markdown files (names ending in `.md` or `.markdown`, any letter
case), read-only. It lists their paths, sorted; pressing one shows it formatted, and *Back to the files* returns. In
the browser the open file belongs to the window and is kept through a reload and a restart, the list and the file
follow changes made outside, and a file that is gone gives way to the list.

A file is listed and opened only when it is a regular file whose real location (symlinks followed) is inside the
project, Git does not ignore it (files under `.agent-mut/agents/` are shown even when ignored), and it is not in `.git`
or `node_modules`. This is checked on every request. A file over 1 MB, or one that cannot be read, shows a message.

Rendered: headings, paragraphs, bulleted, numbered and task lists (nested too), pipe tables, block quotes, fenced code
blocks, bold, italic, inline code, links and images; front matter is shown as a code block. Other syntax stays as
text, and HTML is never run. Only `http`, `https` and `mailto` links can be clicked (they open in a new tab), and only
`https` images are loaded; others show their alt text.

```sh
agent-mut render --tab files          # the list
agent-mut render --file README.md     # one file
```

`--file` cannot be combined with `--spec`, `--screen` or a `--tab` other than `files`.

### Insights

The *Insights* tab, after *Activity*, shows how the agents are doing, from the step ledger alone (no Langfuse
needed). *Period* picks "24 hours", "7 days" (the default), "30 days" or "All"; the choice belongs to the browser
window and is kept through a reload and a restart. `insights.period` sets the workspace's own period, which
`agent-mut render` prints, not that of a window. An entry belongs to the period when it ended in it. The figures
follow a step that ends while the tab is open. With no step and no call in the period, the tab says
"No agent steps in this period." Otherwise it has six sections:

- **Totals:** the steps; the share that ended `done`, `approved` or `merged`; the steps that asked for a person
  (`human-needed`); the time the agents worked (the sum of the step durations); their model calls; their tokens in
  and out; their cost; and the model calls outside steps (the Ask box, the chat, ...), counted by name.
- **Per agent:** one row per agent, most steps first: steps, share successful, median and longest duration (the
  median of an even count is the mean of the two middle values), tokens and cost.
- **Per spec:** the 10 specs with the most tokens (in + out), ties to the lower issue: issue and title (pressing the
  row opens the spec), steps, time, tokens, cost and the outcome of its last step. Steps without an issue are left
  out; a spec whose title is not found shows as `#N`.
- **What went wrong:** the steps that ended `failed`, `blocked`, `budget-stopped`, `rejected` or `human-needed`,
  grouped by outcome and the first 80 characters of the reason ("(no reason)" without one), with the count and the
  time (UTC) of the last one; the 10 most frequent groups, ties to the most recent.
- **Lead time:** for each spec merged in the period, from the start of its first step ever (also before the period)
  to the end of the step that merged it: the median, the shortest, the longest, and how many specs.
- **Steps per day:** a bar chart with one bar per UTC calendar day the period touches (the last 30 days for "All").
- **Critics:** only when a critic ran in the period, after the six above: per critic, the runs (each round counts) and
  the runs that asked for changes.

Money is only what the harness reports (Claude Code does; the Anthropic API, Pi and Google Antigravity do not): "$1.20" when every step
reported a cost, "$1.20 (12 of 40 steps)" when only some did, and "not reported" when none did.

```sh
agent-mut render --tab insights
agent-mut act insights.period '{"period":"30d"}'    # 24h, 7d, 30d or all
agent-mut insights                                  # the last 7 days, as text, from the ledger file; no workspace needed
agent-mut insights --days 1 --json                  # the figures as JSON, with each spec's title
```

`--days` takes a whole number above 0 (7 by default); anything else prints an error and exits with 1.

### The history of a spec

The Spec panel has a **History** section above the comments: the steps the ledger holds for the spec, newest first,
the newest 20. It needs no Langfuse. Each row shows the time (UTC), the agent, the column, the outcome as a badge,
the duration, the model calls, the tokens in and out, the cost when it was reported, and the reason, cut at 200
characters with `…`; a field a ledger line does not have shows `–`. `done`, `approved` and `merged` are green;
`blocked`, `human-needed`, `rejected`, `budget-stopped` and `failed` are amber (the badge has no red), and any
other outcome is plain. A step with a trace id shows it as code, with an *Open* link to the trace once Langfuse is
connected and its project is known.

A totals line sits above the rows, over every step of the spec, not only the 20 shown:

```
12 steps · 3 not successful · 41 min · 1.2M tokens in / 80k out · $4.10
```

"Not successful" counts every step whose outcome is not green; the cost is there only when a step reported one.
When the ledger has entries, the "Recorded since …" line of the whole ledger sits above the rows. A spec without
steps shows no totals and says "No step of this spec was recorded yet. Steps are recorded from the first start of a
workspace that has the step ledger." when the ledger is empty, or "No step of this spec was recorded." (under the
"Recorded since …" line) when it holds other specs' steps only. The section follows a step that
ends while the panel is open, without touching what you are typing. The answer form of a spec that waits for a
person shows the row of its last step under the reason. `agent-mut render --spec <id>` prints the section as the
totals line and a Markdown table with the same columns and limit.

### What an agent is doing now

While a column agent works, its card on the board shows one line under its badges, and the Spec panel shows
the same line under its info line:

```
builder · call-model · request 7 · edit_file src/agents/chat.ts · 3 min
```

- The agent, then the phase: the names of the step's trace observations (see "Traces" under *Langfuse*). A
  build goes through `checkout-branch`, `call-model`, `commit-change`, `run-install`, `run-checks` (with the
  command that runs), `publish-branch` and `open-pull-request`; a review through `fetch-pull-request`,
  `call-model`, `merge-pull-request` and `post-review`; a rewrite has `call-model` only. A step that has not
  named a phase yet shows the agent and the minutes.
- On the Anthropic API, `call-model` says which request of the tool loop runs (`request 7`) and the tool it
  calls with its `path` or `pattern` argument. Nothing else of a call is shown: no file content and no text of
  the model. On Claude Code, Pi and Google Antigravity the phase has no detail.
- The minutes are the whole minutes since the phase began; they move once a second while the step runs.
- A path is shown as plain text, never as Markdown, and cut at 120 characters with `…`.
- `agent-mut status` prints the line under each working spec, and `agent-mut run status` one line per working
  spec, both through the running workspace. The chat's digest has it for a running spec.
- The line is kept in memory only: it is gone when the step ends, also when it fails or is stopped, and nothing
  of it is written to `.agent-mut/` or shared. The interface hears of a spec's progress at most once a second;
  the last report of a second is sent when the second ends.

## Langfuse

agent-mut can send every model call to [Langfuse](https://langfuse.com) as a trace and keep a
copy of the agents' instructions as Langfuse prompts. It is on when `LANGFUSE_PUBLIC_KEY`,
`LANGFUSE_SECRET_KEY` and `LANGFUSE_BASE_URL` are all set in the environment of the agent-mut
process and `AGENT_MUT_LANGFUSE` is not `off`. Otherwise nothing is imported, sent or fetched.
The keys are read from the environment only; they are never stored or shown.

The header's *Langfuse* button, there whether Langfuse is on or off, opens the **Langfuse panel**. When Langfuse is
off the panel holds only the sentence that says so. The app keeps one set of results for all its browser windows: a
window that opens the panel starts with no search, and a later search in any window shows in every open one. Otherwise
it has three sections:

- **Prompts:** the rows of `agent-mut langfuse status`, read when the panel opens: per agent, the prompt and version
  that is a copy of its instructions, or "local instructions" (with the version that differs, if one does). *Create missing prompts* (admins only) does what `agent-mut langfuse push` does,
  shows its text and reads the rows again; it never overwrites a prompt.
- **Traces:** the filters Issue (a whole number), Step, Outcome ("All" or one of the outcomes below) and Run, and the
  box "Show cost" (off each time the panel opens). Nothing is read until *Search*, which lists the rows of `agent-mut
  langfuse traces` (the newest 20, newest first) with an *Open* link to each trace and *Show the tree*: one request for
  the list (and one for the project id, the first time), without costs. With "Show cost" it also reads their costs. An
  empty field and "All" are no filter.
- **Links:** "Open Langfuse" (the traces page), and with a run or an issue in the filters the page of that run or of
  that issue's session, as `agent-mut langfuse web` builds them.

Every read of the panel goes through the reads of the Spec panel's Traces section: it waits at most 20 seconds, a
failure is one fixed sentence, and an answer for a panel closed or searched again since is dropped. The panel shows that
sentence as the reason of a message worded as in [docs/errors.md](docs/errors.md). A refused or failed *Search* or
*Create missing prompts* also writes that message once to the Activity log. `agent-mut render
--surface langfuse` prints the panel, and `agent-mut act langfuse.traces '{"issue":"121"}'` searches and prints the
line above the rows.

**Reading within Langfuse's rate limit.** Langfuse lets a key read the observations 30 times a minute. A list of
traces is one request, so the lists show no cost unless asked for ("Show cost", *Show costs*, `--cost`): the cost of a
trace takes one request or more. The step ledger (the *Steps* tab, the *History* section) and the trace tree show
costs too. Costs asked for are read three at a time, within a budget of their own: 12 seconds and 25 requests (a
second page and a retry count, a cost kept in memory does not), whichever ends first, and never past the 20 seconds
of the read. agent-mut keeps the cost of a finished trace in memory for 10 minutes (an open trace, or a cost that
could not be read, is read again next time), so a second try reads the rest. The interface, the chat and the commands
of one process share that one reader. A cost that was not read shows `-`, and a line under the list says so, such as
"Cost read for 14 of 20 traces. Press Search again for the rest." ("Press Show costs again" in a spec's Traces
section, "Run it again" on the command line); the list is still shown, and when every cost was read there is no line.
When the list itself does not arrive within 20 seconds, the read ends with "Langfuse is slow to answer (20 seconds).
Try again."; "The traces could not be read: …" means Langfuse is off, cannot be reached, or refused the keys. The
panels put that sentence in a message worded as in [docs/errors.md](docs/errors.md) ("Langfuse could not be read. …").
When Langfuse answers "too many
requests" (429) asking to wait at most 10 seconds, agent-mut waits and asks once more; a longer wait, or a second
refusal, ends the read with "Langfuse could not be read. Langfuse is limiting reads (30 per minute for this key).
Nothing was changed. Try again in N seconds.", where N is what Langfuse asked for (60 when it did not say, at most 120). It means the keys are fine: wait N seconds and
search again. A read of traces waits at most 20 seconds in total, that wait included; the prompts read before each
step keep their 5 seconds.

- **Traces.** A step of a column agent is one trace: an `agent` observation named after the agent, with a
  `call-model` generation below it for each model request (model, the system and user messages, the
  answer, tokens and cost). The parts of the step outside the model are `tool` observations below it,
  in the order they happen: for a build `checkout-branch`, `commit-change`, `run-install`, `run-checks`
  (one `run-command` per command, with `exit_code`, `duration_ms` and the last 4 KB of its output),
  `publish-branch` and `open-pull-request`; for a review `fetch-pull-request`, `merge-pull-request`,
  `retarget-stacked-pull-requests` (when stacked pull requests were moved) and `post-review`. The
  assistant, an agent draft and a user agent's action are single generations named
  `assistant`, `agent-draft` and `agent-action`, with the `harness` and `model` they ran on. All traces of a spec share the session
  `<owner>/<repo>#<issue>` (`<repo>:<card id>` before it has an issue) and the tag `agent-mut`; steps
  of an autonomous run also have the tag `autonomous`. The metadata values are strings, so each one is a
  filter: `step`, `card` (and the older `spec`), `issue`, `column`, `actor` (`agent:<name>`), `run`,
  `attempt`, `agent`, `harness`, `model`, `tools`, `branch` and `outcome`, one of `done`, `approved`,
  `rejected`, `merged`, `blocked`, `human-needed`, `budget-stopped` and `failed`. `failed` has level
  `ERROR` and `blocked` level `WARNING`, both with the reason as status message.
- **Steps without a model.** Creating, editing, moving and archiving a card (`create-spec`, `edit-spec`,
  `move-card` with `column` and `to_column`, `archive-spec`), answering the questions of a mark and clearing
  a mark (`answer-questions`, `clear-human-needed`), and a run claiming and releasing an issue (`claim-spec`,
  `release-spec`) are each a short trace of their own (a `span`), in the spec's session, with `actor` `user`,
  `run` or `agent:<name>`. A step that is refused before it starts is still a trace, with outcome `blocked`,
  level `WARNING` and the reason: a move against a flow rule or a full column (`move-card`), and an agent step
  stopped by the spec budget (named after the agent). A member's attempt at a change only an admin may make
  is a `blocked` trace too, with actor `user` and the refusal as status message: `change-columns`,
  `change-budgets`, `change-rules`, `change-guardrails`, `change-checks`, `start-run` (other limits than the
  defaults), `save-agent`, `delete-agent` and `push-prompts` (*Create missing prompts* of the Langfuse panel). These are about no spec, so they go in the session
  `<owner>/<repo>:workspace`, are not counted in any spec's `n` and get their trace id from Langfuse.
- **Sync.** Each spec a sync pulled or pushed and changed is one `sync-spec` trace (a `span`) in the spec's
  session (the session of its new issue for a spec shared for the first time), with `actor` `sync` and
  `changed`, the comma-separated list of what changed, in this order: `title`, `body`, `labels`, `column`,
  `comments`, `state`. A difference in line endings, trailing space or the order of labels and comments is no
  change, and a sync that changed nothing records nothing. A spec the sync could not share has outcome `failed`,
  level `ERROR` and the reason as status message; under `AGENT_MUT_TRACE_CONTENT=metadata` that reason is a fixed
  sentence, because it may name the spec, and the real one stays in the activity log. Recording never makes the
  sync wait or fail.
- **Autonomous runs.** A run is one `autonomous-run` trace in the session `run:<run id>`, open for the whole
  run, with an event for each decision: `pick-spec`, `skip-spec` with the `reason` (`marked`, `claimed`,
  `dependency`) and `stop-run` when a budget ends it. Its outcome is `done`, `budget-stopped` or `failed`. The
  steps the run makes stay in their spec's session, with the `run` metadata and the tag `autonomous`.
- **Trace ids.** Every trace has an id that can be found without searching: `createTraceId(seed)` of
  `@langfuse/tracing`, where the seed is `<owner>/<repo>#<issue>:<login>:<n>` (`<repo>:<card id>:<login>:<n>`
  before the spec has an issue, `local` for the login without GitHub) and `n` counts the traced steps of the
  spec on this machine, blocked ones included; it is kept in the spec's file under `.agent-mut/specs/`. The
  seed of a run is `run:<run id>`. The activity log line of a step ends with ` · trace <id>`.
- Text over 200,000 characters is cut. Traces are sent when the workspace stops and before
  `act`, `run`, `spec new` and `sync` exit.
- **Content.** `AGENT_MUT_TRACE_CONTENT=metadata` keeps the text on the machine: no spec text, prompt,
  answer, tool input or output, command output or comment is sent, only names, times, models,
  usage, cost, ids, outcomes and reasons. The default is `full`; any other value counts as
  `metadata`, with one warning. Secrets are hidden in both modes. The header line shows
  `trace content: <mode>` while Langfuse is connected.
- **One generation per request.** Spans of the Anthropic SDK itself (`anthropic.messages.create`) are
  not sent, so a request through the Anthropic API is counted once, in `call-model`.
- **Prompts.** The agent's issue is the truth for its instructions; Langfuse only receives a copy,
  the text prompt `agent-mut/<name>` with the label `production`. An edit in Langfuse never changes
  what an agent runs with. The prompt is read before each step and at each sync (60 seconds cache,
  5 seconds timeout); when it differs, the activity log says so once for each such prompt, and the
  Activity tab has a **Copy into `<name>`** button that saves its text (cut to 20,000 characters)
  as the agent's instructions (admin only) and writes nothing to Langfuse. A chat prompt is ignored.
- **Copying.** Saving an agent with changed instructions (admin only), or a sync that finds them
  changed since the last copy, creates a new version of the prompt; a missing prompt is created.
  The hash of the copied instructions is kept in the settings block of the agent's issue, so every
  workspace knows it. While there is no hash yet, an existing prompt is never overwritten. A failed
  copy is made by a later sync. At a sync only an admin's workspace writes, and only for an issue
  that an admin edited last; for an issue in the old format, which keeps no hash, it only creates a
  missing prompt. `agent-mut langfuse push` creates the prompt of every agent that has
  none; `agent-mut langfuse status` shows, per agent, whether its prompt is a copy of the
  instructions or differs.
- A Langfuse failure never fails a step; it is reported once in the activity log.
- Tests set `AGENT_MUT_LANGFUSE=off` when they start the CLI.

### Find the traces of an issue in Langfuse

The Spec panel of an issue shows **Traces of this issue**, a link to its session, and the number of steps
traced on this machine (`n`), once Langfuse is connected and has told agent-mut its project id. The
*Activity* tab shows the trace id at the end of a step's line; for an agent, at the end of each line it writes
during its step.

The same list as `agent-mut langfuse traces --issue N` is in the Spec panel too, in its **Traces** section (a spec
with an issue, while Langfuse is connected): the 20 newest steps with time, step, outcome, duration and an *Open*
link to the trace, without costs. While it lists a step, *Show costs* reads the rows again with their costs, within
the budget of the cost reads, and says under them how many were read when some were not. *Show the tree* opens a panel with the step's observations as a collapsible tree, the
trace and its first level open, and the details of the selected observation beside it: name, type, start, duration
(none while it has not ended), model, tokens, cost, level and status message, and under the `full` content mode its
input and output, each cut at 4,000 characters with a `… [cut, N more characters]` line. An observation whose parent
is missing is shown under the trace. The section reads when the panel opens and on *Refresh* and *Show costs* only,
waits at most 20 seconds (a short rate limit is waited out once), and shows one message when Langfuse cannot be
read, is slow to answer, or is limiting reads (the messages of *Langfuse*); `agent-mut act spec.traces '{"id":"s3"}'`,
`spec.traceCosts '{"id":"s3"}'`, `spec.tree '{"trace":"<id>"}'` and `spec.treeSelect '{"id":"<observation id>"}'` do
the same. The tree panel shows the trace id under its heading. On a screen wider than 900 pixels the tree's dialog is
wider (up to 960 pixels), with the tree and the details side by side; on a narrower one they are one above the other.
Each scrolls on its own, at most 68% of the window high.

In the Langfuse UI, open *Tracing → Traces* and add filters:

| To find | Filter |
| --- | --- |
| Every step of issue 12, in order | `Session ID` `=` `owner/repo#12` (or open *Sessions* and search for it) |
| One kind of step | `Metadata` `step` `=` `move-card` (or `builder`, `reviewer`, ...) |
| What went wrong | `Metadata` `outcome` `=` `failed` (or `blocked`, `budget-stopped`, ...) |
| The steps of an autonomous run | `Metadata` `run` `=` `<run id>`; the run itself is the session `run:<run id>` |

A spec's traces from before it had an issue are in the session `<repo>:<card id>`; `Metadata` `card` `=` `s3`
finds them together with the later ones. From the terminal, the same is read through the API
(`GET /api/public/v2/observations` and `GET /api/public/projects`):

```sh
agent-mut langfuse traces --issue 12              # newest first: time, step, issue, outcome, duration, trace id
agent-mut langfuse traces --issue 12 --cost       # the same with a COST column, read within the budget of the costs
agent-mut langfuse traces --card s3 --outcome failed -n 50   # also --step NAME, --run ID, --actor user|run|agent:<name>
agent-mut langfuse show --trace <id>              # the observation tree: name, type, duration, model, tokens, cost, level
agent-mut langfuse show --issue 12 --step builder --last     # several matches without --last: lists their ids, exit 1
agent-mut langfuse web --issue 12 --open          # also --trace ID, --run ID, or nothing for the traces page
```

`traces` shows 20 rows unless `-n` says otherwise, and with `--cost` under the table the line "Cost read for M of N
traces. Run it again for the rest." when some costs were not read (exit code 0). Each command exits with 1 and one
sentence when Langfuse is off or cannot be reached, and `traces` and `show` with the rate-limit message when Langfuse
is limiting reads, or "Langfuse is slow to answer (20 seconds). Try again." when it did not answer within 20 seconds. Trace ids count steps per machine, so one login working on the same spec on two
machines can give two steps the same id: such a trace shows two root observations.

## How sharing works

| In agent-mut | On GitHub |
| --- | --- |
| A spec | An issue labelled `spec`; the issue body is the spec, followed by a hidden block |
| The spec's column | The label `flow:<column id>`; the closing column closes the issue |
| A spec waiting for a person | The label `human needed`; the reason and the questions are in the hidden block |
| An agent's comment | An issue comment |
| The flow | One issue labelled `agent-mut:flow`, with the definition in a JSON block |
| An agent | An issue labelled `agent-mut:agent`: description and instructions as Markdown, the settings in a JSON block |
| An autonomous run | An issue labelled `agent-mut:run`, closed when the run ends (see [Autonomous run](#autonomous-run)) |
| Saved screens and customizations | One issue labelled `agent-mut:views`, a JSON block per view (see [Shared views](#shared-views)) |
| A step of an agent or a session | A comment on the spec's issue (see [The step ledger](#the-step-ledger)) |
| Peers, messages, claims, leases and tasks | Comments on the bus issue and on spec issues, and task sub-issues (see [Peers and messages](#peers-and-messages)) |

The whole table, with the GitHub Project's fields and the marker formats, is in
[docs/architecture.md](docs/architecture.md).

Any issue you label `spec` on GitHub appears on the board at the next sync. Moving
it there is changing its `flow:` label. A local change that has not been shared yet
wins over the remote copy; otherwise the remote copy wins. A spec's title and text are the exception, below.

### Local paths

Whatever agent-mut posts to GitHub has the local paths of this machine replaced: a path inside the project or a
worktree becomes relative (`src/a.ts:12`), one under your home directory `~/…`, one under the temporary directory
`<tmp>/…`. Files in `.agent-mut/`, the workspace, the terminal and Langfuse keep the full text. What was posted before is
not rewritten: `agent-mut local-paths` prints a link to each comment and review that still holds such a path, and
changes nothing. See [docs/architecture.md](docs/architecture.md) for what is and is not replaced.

### Rebuild from GitHub

`agent-mut rebuild`, and the first sync of an empty project, recreate the workspace from GitHub. Only the repository
name is needed: that of the clone, `--repo <owner/name>`, or the one kept in `.agent-mut/meta.json`.

- **Restored:** specs, the flow with its budget limits, agents with their tools and roles, saved screens and
  customizations, the posted steps (so the Steps tab, Insights and budget usage count them) and the records of runs.
  A restored run has its times, state, specs and totals, but no step messages or stop reason: those are never posted.
  Agents are those of GitHub: a default agent that is not there is not added again.
- **Kept:** `rebuild` clears nothing. The activity log, chats, records not posted yet and old history stay as they are.
  Like a sync, it also shares local changes and posts waiting records.
- **Local only:** the activity log and the chats are a view of this machine, not workspace state. They are never
  shared or restored, and nothing a run or an agent needs depends on them.
- It does not run while the workspace is running: stop it first.

**Old history.** Step and run records written before they were posted on GitHub stay on their machine, and are lost
with its `.agent-mut/`. `agent-mut rebuild --push-history` posts them once (backfill): each old run record becomes a
closed `agent-mut:run` issue (marked interrupted when it has no end; a very large one is shortened), and each old step
record a comment on its spec's issue, or else on its run's issue. Records with neither are skipped and counted.
Running it again, also from a copy of the directory, posts nothing twice; if GitHub fails or limits requests partway,
run it again. Model calls outside steps are not posted. A plain `rebuild` or `sync` posts no old history.

### The GitHub Project

The board can also be a GitHub Project (Projects v2) of the repository's owner, where people see and move the specs:

```sh
gh auth refresh -s project            # once: the token needs the `project` scope
agent-mut project connect             # create a project named after the repository, or repair the connected one
agent-mut project connect 7           # link the existing project #7 (again with another number: relink)
```

`connect` is for admins, with a token that can write projects (`project`, not only `read:project`); without it
nothing is changed. It links the project to the repository, makes the options of its *Status* field the columns of
the flow, and stores the number in the flow issue, so every machine that syncs uses the same project. An option keeps
its id, so no item loses its value; options that no column matches and that items use stay until the next sync.
`connect` never writes the Status of an item. Each sync then:

- adds every shared spec that is not on the project, and keeps the options in step with the columns (add, rename,
  reorder, remove). An item that is no spec keeps a Status that is a column, and gets the first column otherwise;
- sets the Status of a card that moved here. When the card and the item both moved, **the card wins**, as it does for a
  spec this machine has not seen on the project before;
- moves the card of an item that moved on the project, as a drag on the board does: the flow's rules and column limits
  apply, and the column's agent starts. A move they forbid is undone, with a comment on the issue and a line in the
  Activity log. A sync that cannot start the agent (`agent-mut sync`, or a change made from a shell or over MCP, with
  no workspace running) leaves a move into a column with an agent for the running workspace or `agent-mut act
  sync.run`, and says which moves wait; a move into a column without an agent is applied by any sync. A move of a spec
  that is in conflict with its issue waits too, until a side is chosen.

The `flow:` labels are written with or without a project. Without one, or when it cannot be reached or the token lacks
the scope, sync works as before and says why; `agent-mut doctor` says what is missing. The Iteration field and a field
for the agent are not set yet.

The project also has a single-select field *Human needed* with the option `yes`. `connect`, or the next sync, creates
it (or adds `yes` to it); a field of that name with another type is left unchanged and reported. Each sync sets it to
`yes` on the specs whose issue has the `human needed` label and empties it on the others. It only shows the label: an
edit of it in the project changes nothing and is overwritten by the next sync.

### The hidden block

The body of a spec's issue ends with an HTML comment, `<!-- agent-mut:spec … -->`, that GitHub does not show. It holds
the "human needed" reason, the questions with their answers, the dependencies as issue numbers and the completion time,
so that another machine, or a rebuilt `.agent-mut/`, gets them. agent-mut's editor and agents see the text without it.
No block is added while all of these are empty. A dependency on a spec that is not shared yet stays on this machine
until that spec has an issue.

- Each field is compared on its own. One changed on both sides is a conflict (below); the Spec panel names it.
- A block that cannot be read (damaged, or of a newer version) is left as it is: the text still syncs, the local fields
  stay, *Activity* says so and the Spec panel offers **Keep mine**. Keep mine, or saving one of these fields here,
  writes a fresh block.

### Conflicts

A sync compares a spec's title and text, and its issue's, with what it saw at the last pull or push (line endings do
not count). When only one side changed it is pulled or pushed; the same edit on both sides changes nothing. When both
changed and differ, neither is written: the card shows **conflict**, *Activity* says so once, and the Spec panel shows
*Mine* and *Theirs* with **Keep mine** (writes the local title and text to the issue) and **Take theirs** (replaces the
local ones). Both apply to the fields of the hidden block in conflict too. When only fields are in conflict, a text
that changed on one side alone is no part of the choice: a change on the issue is pulled as usual, while a local change
is kept and pushed only after you choose a side. From a shell: `agent-mut act spec.keepMine '{"id":"s3"}'` and
`spec.takeTheirs`.

- Both choices read the issue again. If it changed once more, nothing is written and you choose again.
- While in conflict a run leaves the spec alone, the column's agent does not rewrite it, and agent-mut does not move
  its card. Column, labels and comments still sync, also a column changed in the GitHub Project. You can still edit the
  local text; the mark clears by itself when the two sides no longer conflict.
- *Take theirs* is refused while the panel holds unsaved edits. The web app does not save over a title or text that
  changed since you typed: the panel says `Changed outside this window.` and you choose *Keep mine* or *Use theirs*.
- The first sync after an upgrade, or of a rebuilt `.agent-mut/`, has nothing to compare with and follows the rule
  above once: a change that is not shared yet can then still overwrite an earlier edit of the issue.

The comments on a spec's issue are pulled at each sync and shown read-only under the
spec in the editor, oldest first, with an *agent* mark on comments written by agents
(bot accounts, and comments agent-mut posted for its agents). They are kept in
`.agent-mut/comments/<spec id>.json`. A comment is stored once, by its GitHub id; an
edit on GitHub is pulled, a deletion is not. If the comments cannot be fetched, the
sync reports it and the rest of the sync still completes.

Each sync also pulls the open pull requests whose description closes a spec's issue
("Closes #12"). A card on the board shows the number of the open one as a link to it
(`PR #123`); with several open, the highest number; with none, nothing. A closed or
merged pull request is not shown. The number follows the next sync after the pull
request is linked or changed.

### The agent's issue

The issue carries the whole agent. Its first line is
`This issue shares the agent-mut agent **<name>**: <description>`, the instructions follow under
`## Instructions`, and the issue ends with the line `<!-- agent-mut:settings -->` and a `json` block with `id` (the
agent's name), `harness` (an id, or a list tried in order), `model`, `tools`, `role` and `interface`. An agent whose own text contains that marker line
is not shared, and Activity says so.

- **Pull** restores the whole agent, also one whose file in `.agent-mut/agents/` was deleted. A `tools`, `role` or
  `interface` left out of the block means the agent has none. A `harness` or `model` left out keeps the local one.
- **Only an admin's edit is applied**, to a new agent too. A member who changes the tools of an agent and syncs
  becomes the last editor of its issue: other machines ignore it until an admin edits the issue again.
  That admin edit applies everything the block says, the member's tool grant included, so an admin reads the
  settings block before editing an agent's issue.
- **A block that is not valid** (broken JSON, an unknown tool, a wrong value, the `id` of another agent) refuses
  the whole issue, with the reason in Activity. The issue is not overwritten until you edit the local agent.
- **Old issues** (one JSON block with name and instructions) are still read, and keep the local tools, role and
  interface. The next sync rewrites one in the new format when the local agent has any of these; if machines differ,
  the first to rewrite wins.
- **Upgrade every machine that shares agents.** An older version ignores issues of the new format, and one that
  saves an agent writes the old format back.

### Roles

Every user is an `admin` or a `member`. The role comes from the permission on the
GitHub repository: `admin` and `maintain` make an admin, everyone else is a member.
Roles are changed on GitHub, not in agent-mut. The Flow tab shows your role and the
admins. Without a GitHub repository the local user is an admin.

Only an admin can change the board columns (the interface, `agent-mut act flow.*` and
the assistant) and start a run with limits other than the defaults. A member is refused and told why. When GitHub
cannot be asked, you count as a member and the reason is shown.

Each workspace also checks the flow issue itself: if its last edit was not made by an
admin, the edit is ignored and the activity log gets one note. Changing local files
does not change what other workspaces apply. Agent issues are checked the same way.

### Automatic sync

A running workspace syncs on its own: when it starts, every 60 seconds
(`--sync-interval <seconds>`, 15 at least), and 3 seconds after the last local
change. Everything you create or move is therefore shared without asking, as
public as the repository's issues are.

- **Turning it off:** the *Automatic sync: on* button in the header switches it
  off and on; the choice is kept for this machine in `.agent-mut/meta.json`.
  `--no-auto-sync` switches it off for one run. *Sync with GitHub* always works.
- **When GitHub cannot be reached:** the wait doubles after each failure, up to
  15 minutes, and the failure is reported once. A manual sync that works ends
  the wait.
- **While you type:** a spec that is open in the editor of a connected browser is
  not replaced by an automatic sync; a change made on GitHub arrives after you
  close the panel. What you save is still pushed.
- **Quiet:** an automatic sync that moved nothing leaves no status line and no
  activity entry. Only one sync runs at a time.
- **Without a running workspace,** `agent-mut act` and `agent-mut spec new` sync
  right after the change they make, unless automatic sync is off.

## Source layout

Where the shared state lives is in [docs/architecture.md](docs/architecture.md).

```
browser (web/renderer.js)          A2UI renderer: no application logic
   ▲  server-sent events: createSurface / updateComponents / updateDataModel / deleteSurface
   ▼  POST /a2ui/message: {"version":"1.0","action":{name, surfaceId, sourceComponentId, timestamp, context}}
src/server.ts                      loopback HTTP server
src/agents/runtime.ts              routes each action `<agent>.<verb>` to its agent
src/agents/builtin.ts              the list of the built-in agents, in the order they are registered
src/agents/actions/flow.ts         the flow agents: columns, budgets, rules, guardrails and checks
src/agents/actions/spec.ts         the spec agent and `changeSpec`: create, edit, move, answer, archive, restore
src/agents/actions/run.ts          the run agent and the run controller of each workspace
src/agents/actions/agents.ts       the agent builder: draft, save, edit and delete the agents of the columns
src/agents/actions/sync.ts         the sync agent: sync with GitHub, automatic sync on or off
src/agents/actions/activity.ts     the activity agent: the filter and *Show more* of the Activity tab
src/agents/actions/insights.ts     the insights agent: the period of the Insights tab
src/agents/actions/settings.ts     the settings agent (provider and model of the Ask box) and the surface agent
src/agents/actions/assistant.ts    the assistant agent behind the Ask box: operations and generated panels
src/agents/actions/screen.ts       the rules of a generated screen and the actions its buttons may send
src/agents/actions/screens.ts      the screens agent: save a generated screen, open, rename and delete saved screens
src/core/views.ts                  the saved screens in `.agent-mut/views/screens/` and the customizations in `.agent-mut/views/custom/`: names, atomic writes, checks on every read
src/core/customize.ts              the changes of a customization: `validateChanges` and `applyChanges`, both pure
src/agents/actions/langfuse.ts     the langfuse agent: the Langfuse panel's prompt status, push, trace search and links
src/agents/steps/shared.ts         what the steps of a column agent share: question schemas, the spec prompt, outcomes
src/agents/steps/rewrite.ts        the rewrite step of a column agent with no tools or `read`
src/agents/steps/build.ts          the build step of a column agent with `edit`: commit, checks, publish
src/agents/steps/review.ts         the review step of a column agent with `review`: merge the base, review, merge, label
src/agents/steps/column.ts         the column step: picks the kind of work, counts it against the budgets, records the outcome
src/agents/assistant-setting.ts    the provider of the Ask box, agent drafts and agent screens
src/agents/dashboard.ts            generates the interface from the flow, specs and agents
src/agents/views/app.ts            the components of the main `app` surface: header, status, Ask box and the tabs
src/agents/views/data.ts           the data models of the board, the tabs, the spec editor and the generated screens
src/agents/views/panels.ts         the components of the panels: chat, trace tree, answer form, spec editor, archive and settings
src/agents/harness.ts              the harnesses, the install check, the save check and the fallback along an agent's list
src/agents/anthropic-api.ts        the Anthropic API provider: one request, or the tool loop
src/agents/api-tools.ts            the confined file tools of an agent on an API
src/agents/agent-rules.ts          the rules of the generated skill and of the MCP server instructions
src/agents/trace-tools.ts          the read-only Langfuse tools of an agent granted `traces`
src/agents/trace-definitions.ts    their names, descriptions and input schemas; loads no key and no code
src/agents/trace-bridge.ts         the socket through which a harness CLI calls them, one per step
src/agents/trace-server.ts         the MCP server a harness CLI starts, which only forwards to that socket
src/agents/llm.ts                  the model, through `claude -p` or `pi`; no tools unless a Claude Code agent was granted them
src/agents/repo.ts                 git worktree, commit and push for agents with tools
src/agents/run.ts                  the autonomous run: loop, limits, stop and the run record
src/agents/run-report.ts           the report of a run: its data, the Markdown and the panel's plain lines
src/agents/step-trace.ts           the Langfuse traces of the steps of a spec that make no model call
src/langfuse-read.ts               reads traces back from Langfuse (v2 observations, project id)
src/langfuse-links.ts              the Langfuse pages of a trace, a session and a run
src/langfuse-commands.ts           `agent-mut langfuse traces | show | web`, and the reads of the Spec panel's Traces section
src/cli/commands.ts                the commands, one function each: a new command goes here and is wired into the `switch` in bin/agent-mut.ts
src/cli/doctor.ts                  `agent-mut doctor`: the read-only checks of the workspace, run before the shared set-up
src/cli/mcp-install.ts             `agent-mut mcp install | uninstall`: the edits of the harnesses' files, and where the server is registered
src/mcp/harnesses.ts               the MCP files and entry of each harness; `config-json.ts` and `config-toml.ts` edit them in place
src/mcp/entry.ts                   the command of that entry: `agent-mut`, or this Node with this checkout's `bin/agent-mut.ts`
src/cli/                           helpers of bin/agent-mut.ts: help text and options, the Anthropic API and GitHub connections, the client of the running workspace
src/bus/                           peers and messages on GitHub: the markers, the bus and the operations of MCP and `agent-mut bus`
src/core/select.ts                 which spec a run takes next, and "Depends on" parsing
src/core/activity.ts               the matching of the activity log, shared by the Activity tab and `agent-mut activity`
src/core/local-paths.ts            replaces this machine's local paths in what is posted to GitHub (`src/github/pathless.ts` applies it)
src/core/ledger.ts                 the step ledger `.agent-mut/steps.jsonl`: its entries, read, append, merge with the shared ones, filters and table
src/core/specHistory.ts            the history of a spec from the ledger: rows, totals, totals line and Markdown
src/core/doneFilter.ts             the filter of the Done column: sort by completion time, the modes, the total
src/core/format.ts                 how the observability views write token counts, durations and cost
src/core/insights.ts               the figures of the Insights tab and `agent-mut insights`, from the ledger
src/agents/views/insights.ts       the Insights tab: period picker, sections, chart, and the same rows as text
src/core/progress.ts               what a working agent is doing now: the progress of a running spec and its line
src/a2ui/                          protocol types, the catalog and its validator, surface state
src/a2ui/markdown.ts               A2UI components as Markdown: the Screens tab, saved, generated and agent screens
src/markdown/                      the Markdown of `agent-mut render`, `status` and the MCP render tool, from state
src/agents/views/state.ts          the state of the views, for the JSON API and `src/markdown/`
src/cli/written.ts                 joins what `agent-mut render` and the MCP render tool print, surface by surface
src/core/files.ts                  the Markdown files of the Files tab: which may be read, the list and one file
web/markdown-view.js               the renderer of a Markdown file, to HTML and to safe Markdown
web/fields.js                      which typed, unsaved values a redraw keeps
src/core/                          the flow model and the local store
src/github/                        `gh` wrapper, the issue sync and its automatic schedule
```

The tabs of one browser share one stream (`web/stream.js`): the tab that holds the Web Lock `agent-mut-stream` opens
`/a2ui/stream` and passes each message to the other tabs over the `BroadcastChannel` `agent-mut-stream`, and a new tab
shows the open surfaces at once from that tab's state. So many open tabs do not use up the 6 connections a browser
opens to the workspace, and reloads and clicks do not wait. When that tab closes or reloads, it closes its stream and
another open tab takes over. A browser without `BroadcastChannel` or Web Locks opens one stream per tab, as before.
The same tab holds the stream of the JSON API (`/api/stream`), which names what changed and carries the results of
actions and the status line (see [docs/panel-host.md](docs/panel-host.md)).

The catalog (`GET /a2ui/catalog.json`) is a subset of the A2UI basic catalog —
Text, Image, Row, Column, List, Card, Tabs, Divider, Button, TextField, CheckBox,
ChoicePicker — plus `Badge`, `Mermaid`, `Tree`, `MarkdownDocument`, `KanbanColumn`, `KanbanCard` and `HtmlFrame`
(see [Free HTML pages](#free-html-pages)).

`List` takes an optional `stickToEnd: true`: the browser keeps such a list scrolled to its end when its items
change, unless the user had scrolled away from the end (more than a few pixels). The server's chat surface sets it (the
browser's chat is a component of its own, which does the same); `agent-mut render` ignores it.

`ChoicePicker` takes an optional `action`, sent after the choice changes; bind the picker's value in its context to
send the new choice. The Insights tab's *Period* uses it.

`Tree` draws a collapsible tree. `nodes` is a list of `{ id, label, detail?, children? }` (a literal or a data
binding), `selected` is the id of the selected node, two-way bound to the data model, and `expanded` lists the ids
that start open. Clicking a node's arrow opens or closes it and clicking its label selects it; with the keyboard,
the arrow keys open, close and move, and Enter selects. An optional `action` is sent with the selected id under
`id`. The component knows nothing of Langfuse; `agent-mut render` prints it as an indented list with `▸`/`▾` and the
selected node in bold.

`Mermaid` draws a diagram from Mermaid text. `source` is required (a literal or a
data binding) and `title` is the optional accessible label. The renderer loads the
`mermaid` library on first use, in strict security mode, and follows the light or
dark colour scheme of the browser. An invalid source is shown as text with an error
message. Example:

```json
[
  { "id": "root", "component": "Card", "child": "diagram" },
  { "id": "diagram", "component": "Mermaid", "title": "Login flow", "source": "flowchart TD\n  A[Start] --> B{Valid?}\n  B -->|yes| C[Done]\n  B -->|no| A" }
]
```

### Safety

- The server listens on `127.0.0.1` only and refuses requests whose `Host` or
  `Origin` is not this machine, so a web page cannot drive your agents.
- Agents that use the model have no tools by default. They return JSON; agent-mut
  validates it and decides what to do with it. Spec text that comes from GitHub is
  passed to them as data. Granted tools are limited to files in a separate worktree.
- Generated interfaces can only use catalog components. Text is escaped before it
  is rendered.

## Development

```sh
npm install      # TypeScript and Node types, for the type check only
npm test
npm run typecheck
```

The `test/*-browser.test.ts` files drive a headless Chrome (`AGENT_MUT_CHROME` names another program) to check the
isolation of [free HTML pages](#free-html-pages), and that an open page keeps working after a restart and stays apart
from another project's. They are skipped without Chrome and inside the sandbox of the checks.

## Not in this version

- A shell for the model: agent-mut runs only the declared [checks](#agents-with-tools).
- Deleting a spec from the interface; it can be archived.
- A2UI capability negotiation: the bundled renderer and the server share one catalog.
