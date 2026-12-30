# Architecture

agent-mut has no backend of its own: GitHub issues and the GitHub Project are the only one. `.agent-mut/` in a project
is a cache that can be rebuilt from them, plus the few things that stay on one machine (see
[What stays local](#what-stays-local)). All access to GitHub is in `src/github/gh.ts`.

## What lives where

| State | On GitHub | Notes |
| --- | --- | --- |
| Spec | One issue labelled `spec`. Title and text are the issue's; the column is the label `flow:<column id>`; "human needed" is the label `human needed`. | The reason and questions of a mark, the dependencies and the completion time are in a hidden block of the body. A closed issue is in the closing column; one closed as "not planned" is archived. |
| Flow | The open issue labelled `agent-mut:flow`, as a JSON block: columns, rules, budgets, checks, guardrails and the Project's number. | With several, the lowest number. Only an admin's edit is applied. |
| Stored flows | The open issue labelled `agent-mut:flows`, with `.agent-mut/flows.json` as a JSON block: the active flow's id and the stored flows. Made once that file exists. | As the flow. |
| Agent | One issue labelled `agent-mut:agent` per agent, with its instructions and settings. | Only an admin's edit is applied. Langfuse never overrides the issue: it gets a copy of the instructions, and the agent runs on its own. |
| Steps | One comment per finished step, on the spec's issue. A step of a spec with no issue goes on its run's issue, or on the spec's issue once it has one. | Records of budget use are comments too. The step of a delegated task with no spec is on the bus issue. |
| Runs | One issue per run, labelled `agent-mut:run`, closed when the run ends. | No spec, and not on the Project. |
| Peers | One comment per peer on the bus issue (the open issue labelled `agent-mut:bus`, the lowest number). | Edited as a heartbeat. |
| Messages | A comment on the bus issue; a message about a spec (`#12`) is a comment on that spec's issue. | What was read is kept on the reading machine. |
| Claims | A comment on the claimed spec's issue, and the issue's assignee. A claim of a delegated task is on the bus issue. | Ended by editing the comment. |
| Leases | A comment on the issue of the claimed spec. | Ends at its time limit, or with its claim. |
| Tasks | Split tasks: sub-issues labelled `agent-mut:task` (without sub-issues, a task list in the spec's text), with the split and the states as comments on the spec's issue. Delegated tasks: comments on the bus issue. | Neither is a spec. |
| Project fields | The GitHub Project's **Status** (one option per column) and **Human needed**. | The Project mirrors the board. A card moved there moves the spec; Human needed only shows the label and is never read back. |

The bus issue and the run and task issues are never specs, even with the label `spec`. Nor is an issue labelled
`agent-mut:views`, which earlier versions wrote (see [What was removed](#what-was-removed)).

## Markers

agent-mut finds its data by hidden HTML comments and fenced JSON blocks. In the JSON of a marker, `>` is written as
`\u003e` (bus, step and run markers escape `<` too), so that no value ends the comment.

**Spec block**, at the end of a spec's issue. It has no blank lines. `fence` is added when the text left a code fence
open. A damaged block or one of an unknown version is kept as it is, and the local fields are not changed.

```
<!-- agent-mut:spec
{"version":1,"humanNeeded":null,"questions":null,"dependencies":[12],"completedAt":null}
-->
```

**Agent settings**, at the end of an agent's issue, after `## Instructions`:

````
<!-- agent-mut:settings -->
```json
{ "id": "planner", "harness": "claude", "tools": ["read"] }
```
````

An agent issue without this marker has the old format: one JSON block with the name and instructions.

**Flow**: the first ` ```json ` block of the flow issue.

**Step**, a whole comment: the record, then one line for people.

```
<!-- agent-mut:step {"v":1,"id":"…","agent":"builder",…} -->
**builder** (agent-mut agent): build step done · 42 s · 3 model calls
```

**Run**, in the body of a run issue:

```
<!-- agent-mut:run {"v":1,"id":"r…","host":"…","pid":123,"startedAt":"…","state":"finished",…} -->
```

**Bus**, the first line of a comment, followed by a header and, for some, a text:

```
<!-- agent-mut:bus {"v":1,"type":"claim","id":"c-…","peer":"p-…",…} -->
**p-…** (agent-mut agent): claim of #12
```

`type` is `peer`, `message`, `claim`, `lease`, `delegation`, `split`, `task` (a claim of a split task), `baseline`
(what the next hand-in of a column is compared with), `hand-in` (one in progress) or `task-issue` (in the body of a
task's sub-issue). A line of a task list ends in `<!-- agent-mut:task <key> <hash> -->`.

A bus or step marker counts only when its author may write to the repository. A run issue counts when its author is the
signed-in user or may write.

## Rebuild from GitHub

`agent-mut rebuild [--push-history] [--repo <owner/name>]` recreates `.agent-mut/` by a sync that also restores the
records of ended runs, as the first sync of an empty project does. It adds and updates, and clears nothing. Being a
sync, it also shares local changes that are waiting. Stop the running workspace first.

What a rebuild does not bring back: card ids (`s3`) are of one machine, so use issue numbers; a restored step has no
`reason`, and a restored run has no step messages, commands or stop reason.

`--push-history` then posts the step and run records made before they were shared automatically. A record with no spec
issue and no run issue is skipped, and `call` lines (model calls outside a step) are never posted. Running it again
posts nothing twice. `agent-mut doctor` lists what is not shared yet.

## What stays local

| In `.agent-mut/` | Why |
| --- | --- |
| `steps.jsonl`, `runs/` | The full records: a step's `reason`, a run's stop reason, step messages and commands can hold local paths. |
| `activity.jsonl`, `chats/` | The log and your conversations are of this machine. |
| `meta.json`, the usage carry-over | Choices and counters of this machine, such as the provider of the Ask box. |
| `bus/` | A cache of comments, what was read, the command-line peer id and ends that failed and are tried again. |
| Checkouts (`worktrees/`, `sessions/`) | Work on this machine's clone. |
| Sync state (in the specs) | What was last seen of GitHub, changes not yet shared and conflict copies. |
| `views/` | Files of an earlier version (see [What was removed](#what-was-removed)). |

API keys and tokens come from the environment or `gh`; agent-mut does not post them on purpose.

## What is posted

Whoever can read the repository can read everything below. In a public repository that is everyone.

**The "never posted" rule covers step records and `agent-mut:run` issues only:** they carry no step `reason`, no stop
reason, no step messages and no commands. The same kind of text reaches GitHub by other routes:

- When a run ends, each spec it worked on (except one another session holds) gets a comment with the run's stop reason
  and, for a spec that waits for a person, the "human needed" reason.
- A run posts many of its step messages as comments on the spec's issue: moves, refusals, stops and "human needed"
  marks.
- When the work on a spec fails in a run, the error text goes into a comment and into the issue's hidden block. The
  "human needed" reason is always in that block, and it can be the text of an error.
- An agent's comment can quote an error too, such as a failed merge or checks that could not run.
- The build step posts the check results (each command and, for a failed one, the end of its output) as a comment, and
  writes them into the spec's text under `## Check results`.

Also posted:

- specs, the flow (with the declared check commands) and agents (with their instructions);
- the peer comment, with the harness, the host name and the agent name; claims and leases, with the leased paths;
- the step records, with the title, agent, harness and, for work by a session, `peer` and `host`;
- the run issues (host, process number, times, state, totals, specs);
- messages; a delegated task's request, summary and result; the titles of split tasks and the note that ends one;
- comments of agents, critics, budgets, hand-ins (the session's summary) and syncs, and answers to questions;
- branches and pull requests, with their descriptions and reviews;
- iteration issues (`iteration`): branch, commit subjects and outcome.

With Langfuse on, traces go to Langfuse, not to GitHub (see the README).

## Local paths in what is posted

Every title, body and comment that agent-mut writes to GitHub, also in a hidden block or a marker, has the local paths
of this machine replaced. There is one function (`src/core/local-paths.ts`), applied where `gh` is called
(`src/github/pathless.ts`, the only way to get the client) and by the encoders of the hidden payloads.

| A path | Becomes |
| --- | --- |
| inside the project | relative to its root: `src/a.ts:12` |
| inside a worktree or session checkout of agent-mut, also a removed one | relative to that checkout's root |
| under the home directory, outside the project | `~/…` |
| under the temporary directory (the system's, and `/tmp`) | `<tmp>/…` |
| a root on its own | `.`, `~` or `<tmp>` |

`file://` URLs of these paths are treated alike. Roots are compared as written and resolved through symbolic links, the
longest first, by whole path segments (`…/agent-mut-old` is not inside `…/agent-mut`).

**Not replaced:** relative paths, URLs of other schemes, paths under none of these roots (`/usr/bin/node`), paths of
other machines, the host name (it tells machines apart), and secrets, which have their own handling. A path glued to
the text before it (other than a flag such as `-I`, an escaped line break or a terminal colour code) is not recognized.
Outside a code block, GitHub's Markdown does not show `<tmp>`.

What is on this machine keeps the full text. A sync compares local text in its replaced form with what GitHub holds, so
a difference that is only the replacement posts nothing and overwrites nothing. A pull decides this field by field (a
title, a body, an agent's description or instructions, each string of the flow): what somebody edited on
GitHub is pulled, with the replaced paths it holds, and the other fields keep their full text. Comments posted before
are not rewritten; `agent-mut local-paths` lists those that hold a local path of this machine.

## The interface

The web app is an ordinary web application: plain browser modules (no framework and no build step) on a JSON API with a
state stream. A coding harness gets the same workspace as Markdown.

### The browser modules

`web/index.html` loads `web/app.js`, the entry point, which makes the other modules and connects them to the server:

| Modules in `web/` | What they do |
| --- | --- |
| `header.js`, `shell.js` | The header, the status line, the Ask box and the tabs. |
| `board.js`, `flow.js`, `agents.js`, `activity.js`, `steps.js`, `insights.js`, `files.js`, `archived.js`, `dependencies.js` | One tab each; `tab.js` holds what they share. |
| `panels.js`, `panel-views.js`, `spec-panel.js`, `chat-input.js`, `chat-view.js` | The panels of a window: the dialogs, the spec panel and the chat. |
| `stream.js`, `recover.js` | The state stream, and the recovery of a page after a restart of the app. |
| `view-state.js`, `drafts.js`, `failures.js` | What a window keeps for itself: its view, its unsaved text and its failures. |

### The JSON API and the state stream

The server (`src/server.ts`) serves the files of `web/` and these routes. What the areas and the stream send is in
`src/api/`, and is redacted by `src/api/redact.ts`.

| Route | What it is for |
| --- | --- |
| `GET /api/state` | Which start of which project this is: `startId` and `repo`. |
| `GET /api/areas/<name>` | One part of the workspace as JSON; the list is `AREAS` in `src/api/areas.ts`. |
| `GET /api/stream` | Server-sent events (`src/api/stream.ts`) that name the areas that changed, so that a page reads them again. They also carry the results of actions and the status line. |
| `POST /api/message` | An action: `{"action":{name, context, …}}`. The page, the command line and MCP all use it. |
| `POST /api/activity` | What a page reported while it could not reach the server, for the activity log. |
| `GET /api/snapshot`, `GET /api/steps` | For the command line: what is open, and the step ledger. |

The page sends the start id with each request of an area, the stream and an action. Another start of the app refuses it
with HTTP 409 and acts on nothing (see [errors.md](errors.md)). What the server does for the panels of a window is in
[panel-host.md](panel-host.md).

The tabs of one browser share one stream (`web/stream.js`): the tab that holds the Web Lock `agent-mut-state` opens
`/api/stream` and passes each event to the other tabs over the `BroadcastChannel` `agent-mut-state`. So many open tabs
do not use up the 6 connections a browser opens to the workspace. When that tab closes or reloads, another open tab
takes over. A browser without `BroadcastChannel` or Web Locks opens one stream per tab.

### The Markdown view

`agent-mut render`, `agent-mut status` and the MCP render tool write the workspace as Markdown, from state: `src/markdown/`
takes the store and what only the running process knows, with the functions of `src/agents/views/state.ts` that the
areas use too.

### What is open

What is open is plain state: an `OpenState` (`src/agents/open-state.ts`), which the running app exposes as `App.state`.
It holds the data of the app and of each open panel by an id, in the order they were opened, and the dashboard
(`src/agents/dashboard.ts`) writes it. It is the server's copy, not the state of a browser window. The ids of what is
open are used under the names `surfaceId`, `openSurface`, `closeSurface`, the `surface.close` action and the
`--surface` option.

## What was removed

- **What:** the interface generated through A2UI (its catalog, protocol and renderer), Customize and saved
  customizations, saved screens, generated screens and agent screens with the Screens tab, `agent-mut screens`,
  `render --screen` and the actions behind them, and the HTML frame.
- **Why:** the owner's decision of 2026-12-27 on #449.
- **Files:** saved customizations and saved screens that an earlier version wrote stay on disk (`.agent-mut/views/`).
  They are never opened, changed, shared or deleted.
- **The views issue:** the issue labelled `agent-mut:views` is kept, and is neither read nor written.
- **Old clients:** an old page, command line or `agent-mut mcp serve` that still requests an `/a2ui/` path gets the
  refusal to restart or reload (`src/old-client.ts`, worded in [errors.md](errors.md)); an old browser page shows that
  the connection was lost until it is reloaded. A command line that finds an old app says "The running workspace is of
  an earlier version of agent-mut: restart it, then try again."

## Source layout

```
browser (web/app.js)               draws the app from the JSON API: no application logic
   ▲  GET /api/areas/<name>, and server-sent events from /api/stream that name what changed
   ▼  POST /api/message: {"action":{name, id, startId, surfaceId, sourceComponentId, windowId, timestamp, context}}
src/server.ts                      loopback HTTP server
src/api/                           the areas of the JSON API, the state stream and the redaction of both
src/old-client.ts                  the refusal that an earlier version's requests get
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
src/agents/actions/assistant.ts    the assistant agent behind the Ask box: operations
src/agents/actions/langfuse.ts     the langfuse agent: the Langfuse panel's prompt status, push, trace search and links
src/agents/steps/shared.ts         what the steps of a column agent share: question schemas, the spec prompt, outcomes
src/agents/steps/rewrite.ts        the rewrite step of a column agent with no tools or `read`
src/agents/steps/build.ts          the build step of a column agent with `edit`: commit, checks, publish
src/agents/steps/review.ts         the review step of a column agent with `review`: merge the base, review, merge, label
src/agents/steps/column.ts         the column step: picks the kind of work, counts it against the budgets, records the outcome
src/agents/assistant-setting.ts    the provider of the Ask box and agent drafts
src/agents/dashboard.ts            keeps the data of the app and the open panels up to date from the flow, specs and agents
src/agents/views/data.ts           the data models of the board, the tabs and the spec editor
src/agents/views/panels.ts         the ids of the panels, and what the spec panel keeps of its dependencies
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
src/agents/views/insights.ts       the data of the Insights tab: the period, sections and chart, and the same rows as text
src/core/progress.ts               what a working agent is doing now: the progress of a running spec and its line
src/agents/open-state.ts           the server's copy of what is open: the data of the app and of each open panel
src/markdown/                      the Markdown of `agent-mut render`, `status` and the MCP render tool, from state
src/agents/views/state.ts          the state of the views, for the JSON API and `src/markdown/`
src/cli/written.ts                 joins what `agent-mut render` and the MCP render tool print, surface by surface
src/core/files.ts                  the Markdown files of the Files tab: which may be read, the list and one file
web/markdown-view.js               the renderer of a Markdown file, to HTML and to safe Markdown
src/core/                          the flow model and the local store
src/github/                        `gh` wrapper, the issue sync and its automatic schedule
```

## Limits

- **GitHub rate limits.** agent-mut does not pace itself against them. A call that hits one fails; unshared specs,
  comments and step records stay for a later sync. A sync reads the comments and pull requests of every shared spec, so
  it costs more as the board grows.
- **Intervals.** A running workspace syncs every 60 seconds (`--sync-interval`, at least 15) and 3 seconds after local
  changes settle; after failures it waits longer, up to 15 minutes. A peer refreshes every 2 minutes and is gone after
  10. The inbox asks GitHub at most every 10 seconds and waits at most 60.
- **500 issues per label.** A sync lists at most 500 issues of a label; for specs that count includes closed ones. At
  most 200 open pull requests are read.
- **Sizes.** A message or delegated request has at most 8,000 characters; a run record that does not fit in one issue
  body (65,536 characters) is cut.

Known limits:

- The names real MCP clients send are not verified, so a session may not match its harness.
- A machine on an older agent-mut ignores `external`.
- A running step's usage is invisible to other processes until it ends.
- A Build step in parallel with a delegated task on the same spec can pass the spec limit by one run.
