# Architecture

agent-mut has no backend of its own: GitHub issues and the GitHub Project are the only one. `.agent-mut/` in a project
is a cache that can be rebuilt from them, plus the few things that stay on one machine (see
[What stays local](#what-stays-local)). All access to GitHub is in `src/github/gh.ts`.

## What lives where

| State | On GitHub | Notes |
| --- | --- | --- |
| Spec | One issue labelled `spec`. Title and text are the issue's; the column is the label `flow:<column id>`; "human needed" is the label `human needed`. | The reason and questions of a mark, the dependencies and the completion time are in a hidden block of the body. A closed issue is in the closing column; one closed as "not planned" is archived. |
| Flow | The open issue labelled `agent-mut:flow`, as a JSON block: columns, rules, budgets, checks, guardrails and the Project's number. | With several, the lowest number. Only an admin's edit is applied. |
| Agent | One issue labelled `agent-mut:agent` per agent, with its instructions and settings. | Only an admin's edit is applied. Langfuse never overrides the issue: it gets a copy of the instructions, and the agent runs on its own. |
| Views | The open issue labelled `agent-mut:views` (the lowest number): saved screens and customizations. | Only an admin's workspace writes it, and only an admin's edit is applied. |
| Steps | One comment per finished step, on the spec's issue. A step of a spec with no issue goes on its run's issue, or on the spec's issue once it has one. | Records of budget use are comments too. The step of a delegated task with no spec is on the bus issue. |
| Runs | One issue per run, labelled `agent-mut:run`, closed when the run ends. | No spec, and not on the Project. |
| Peers | One comment per peer on the bus issue (the open issue labelled `agent-mut:bus`, the lowest number). | Edited as a heartbeat. |
| Messages | A comment on the bus issue; a message about a spec (`#12`) is a comment on that spec's issue. | What was read is kept on the reading machine. |
| Claims | A comment on the claimed spec's issue, and the issue's assignee. A claim of a delegated task is on the bus issue. | Ended by editing the comment. |
| Leases | A comment on the issue of the claimed spec. | Ends at its time limit, or with its claim. |
| Tasks | Split tasks: sub-issues labelled `agent-mut:task` (without sub-issues, a task list in the spec's text), with the split and the states as comments on the spec's issue. Delegated tasks: comments on the bus issue. | Neither is a spec. |
| Project fields | The GitHub Project's **Status** (one option per column) and **Human needed**. | The Project mirrors the board. A card moved there moves the spec; Human needed only shows the label and is never read back. |

The bus issue and the run, task and views issues are never specs, even with the label `spec`.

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

**Flow**: the first ` ```json ` block of the flow issue. **Views**: the line `<!-- agent-mut:views -->`, then one
` ```json ` block per view, `{"view":"screen/<id>","content":{…}}` or `custom/<tab>`.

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
| Sync state (in the specs and views) | What was last seen of GitHub, changes not yet shared and conflict copies. |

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
- An agent's comment can quote an error too, such as a failed push, a failed merge or checks that could not run.
- The build step posts the check results (each command and, for a failed one, the end of its output) as a comment, and
  writes them into the spec's text under `## Check results`.

Also posted:

- specs, the flow (with the declared check commands), agents (with their instructions) and views;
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
title, a body, an agent's description or instructions, each string of the flow or of a view): what somebody edited on
GitHub is pulled, with the replaced paths it holds, and the other fields keep their full text. Comments posted before
are not rewritten; `agent-mut local-paths` lists those that hold a local path of this machine.

## Limits

- **GitHub rate limits.** agent-mut does not pace itself against them. A call that hits one fails; unshared specs,
  comments and step records stay for a later sync. A sync reads the comments and pull requests of every shared spec, so
  it costs more as the board grows.
- **Intervals.** A running workspace syncs every 60 seconds (`--sync-interval`, at least 15) and 3 seconds after local
  changes settle; after failures it waits longer, up to 15 minutes. A peer refreshes every 2 minutes and is gone after
  10. The inbox asks GitHub at most every 10 seconds and waits at most 60.
- **500 issues per label.** A sync lists at most 500 issues of a label; for specs that count includes closed ones. At
  most 200 open pull requests are read.
- **Sizes.** A message or delegated request has at most 8,000 characters; views must fit in one issue body (65,536
  characters), and a run record that does not is cut.

Known limits:

- The names real MCP clients send are not verified, so a session may not match its harness.
- A machine on an older agent-mut ignores `external`.
- Two admin machines syncing views at the same moment can drop each other's new view.
- A running step's usage is invisible to other processes until it ends.
- A Build step in parallel with a delegated task on the same spec can pass the spec limit by one run.
