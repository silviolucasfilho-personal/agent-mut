# agent-mut

A local workspace where agents run a spec-driven development flow and generate
their own interface.

- **Everything runs on your machine.** State lives in `.agent-mut/` inside the project.
- **Agents do the work.** Each part of the workspace belongs to an agent: the flow,
  the specs, syncing, building new agents, and the interface itself.
- **The interface is generated.** Agents describe what to show as
  [A2UI](https://a2ui.org) v1.0 messages; the browser only renders them.
- **GitHub issues are how things are shared.** Specs, the flow and the agent
  definitions travel between people as issues. Nothing else is needed.

## Requirements

- Node.js 22.18 or newer (the TypeScript sources run directly, with no build step)
- [`gh`](https://cli.github.com), signed in, for sharing through GitHub issues
- [`claude`](https://claude.com/claude-code) for the agents that use a language model

Without `gh` the workspace works locally. Without `claude`, everything works except
the column agents, the assistant and "Draft with the model". Agents with tools also
need the project to be a git repository.

## Start

```sh
cd your-project          # a clone of a GitHub repository
node /path/to/agent-mut/bin/agent-mut.ts
```

Open <http://127.0.0.1:4747>.

```
agent-mut [serve]            start the workspace
agent-mut sync               share and pull through GitHub issues
agent-mut spec new <title>   create a spec (the body is read from stdin when piped)
agent-mut status             print the board
agent-mut render             print the interface as Markdown
agent-mut act <action> [json]  send an action, as a button of the interface would
  --port <n>  --repo <owner/name>  --no-github  --model <name>
  --no-auto-sync  --sync-interval <seconds>
```

`sync`, `spec new`, `status`, `render` and `act` talk to the running workspace when
there is one for the project on `--port`, so they share one live state: a spec made
with `spec new` appears in the open board at once. When no workspace runs, they work
on the files in `.agent-mut/`, and a workspace started later shows the result.

## Without a browser

The interface is A2UI, so the browser is only one way to draw it. `agent-mut
render` is a second renderer that writes Markdown, for a terminal or for the
conversation of a coding agent:

```sh
agent-mut render                  # everything: header, status, the four tabs, open panels
agent-mut render --tab board      # one tab: board, flow, agents or activity
agent-mut render --spec 6         # one spec, by issue number or by card id (s3)
agent-mut render --actions        # also what every button, card and column sends
agent-mut render --data /flow/columns   # a part of the interface's data, as JSON

agent-mut act spec.create '{"title": "Password reset"}'
agent-mut act spec.move '{"card": "s3", "column": "plan"}'
agent-mut act flow.add '{"title": "QA", "columns": {"@path": "/flow/columns"}}'
```

`act` prints the status line the agents answer with and exits with 1 when they
refuse. `{"@path": "/pointer"}` in a context is replaced by the current value at
that place of the interface's data, as a button does.

The repository carries a Claude Code skill, `.claude/skills/agent-mut/SKILL.md`,
that uses these two commands: ask Claude Code to "show the board" or "move 6 to
Plan", or type `/agent-mut`, and the interface is drawn in the conversation. Copy
the folder into another project's `.claude/skills/` to use it there.

## The flow

1. **Write a spec.** Type a title in *New spec*, then write the spec in the panel.
2. **Move it across the board.** Drag the card, or pick a column in the panel.
   When a spec enters a column that has an agent, the agent rewrites the spec and
   leaves a comment for the team. The default flow is
   Backlog → Spec (`spec-writer`) → Plan (`planner`) → Build → Review → Done.
3. **Define your own flow.** In the *Flow* tab, add, rename, reorder and remove
   columns; give a column an agent, a limit, or make it the column that closes the
   issue. Or ask in plain language: *"Use the columns Ideas, Doing and Done."*
4. **Build agents.** In the *Agents* tab, describe an agent and let the model
   draft its instructions, or write them yourself. Then assign it to a column.
   Grant it tools if it should work in the repository (see below).
5. **Ask for an interface.** *"Show a panel with the specs that are not shared
   yet."* The assistant answers with A2UI components, which are checked against the
   catalog before they reach the screen.
6. **Sync.** The workspace shares everything and pulls what others changed on its
   own; *Sync with GitHub* does it at once.

## Agents with tools

An agent has no tools unless you grant them in the *Agents* tab.

| Tools | What the agent does when a spec enters its column |
| --- | --- |
| none | Rewrites the spec text. |
| Read | Reads a checkout of the repository, then rewrites the spec text. |
| Read + change files | Implements the spec on the branch `agent-mut/<issue>-<title>`. agent-mut commits the result. The spec text stays; the agent leaves a comment. |
| … + publish | agent-mut also pushes the branch and opens a pull request that closes the spec's issue. |
| Review | Reads the open pull request that closes the spec's issue, in a checkout of its branch, and answers approve or reject. agent-mut posts the review on the pull request and on the issue. |
| Review + merge | agent-mut also merges a pull request the agent approved, and moves the spec to the closing column. |

- The agent works in a git worktree under `.agent-mut/worktrees/`, created from the
  project's current commit and removed after the run. Your working tree, your
  uncommitted changes and your ignored files are never read or touched.
- The model only gets file tools inside that worktree. It cannot run commands, use
  git or reach the network. Tool calls outside the worktree are refused and logged.
- Every git command is run by agent-mut, with hooks switched off.
- Without *publish*, the commit stays on the local branch, and the activity log
  and the comment on the spec say so. A change that touches `.github/` is never
  published.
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
- Tools are granted per machine and are not shared. If an agent's instructions
  change on GitHub, the next sync switches its tools off until you review it. An
  agent saved by the assistant has no tools.

## How sharing works

| In agent-mut | On GitHub |
| --- | --- |
| A spec | An issue labelled `spec`; the issue body is the spec |
| The spec's column | The label `flow:<column id>`; the closing column closes the issue |
| An agent's comment | An issue comment |
| The flow | One issue labelled `agent-mut:flow`, with the definition in a JSON block |
| An agent | An issue labelled `agent-mut:agent`, with the definition in a JSON block (without its tools) |

Any issue you label `spec` on GitHub appears on the board at the next sync. Moving
it there is changing its `flow:` label. A local change that has not been shared yet
wins over the remote copy; otherwise the remote copy wins.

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

## Architecture

```
browser (web/renderer.js)          A2UI renderer: no application logic
   ▲  server-sent events: createSurface / updateComponents / updateDataModel / deleteSurface
   ▼  POST /a2ui/message: {"version":"1.0","action":{name, surfaceId, sourceComponentId, timestamp, context}}
src/server.ts                      loopback HTTP server
src/agents/runtime.ts              routes each action `<agent>.<verb>` to its agent
src/agents/builtin.ts              flow · spec · agent (the builder) · sync · assistant
src/agents/dashboard.ts            generates the interface from the flow, specs and agents
src/agents/llm.ts                  the model, through `claude -p`; no tools unless the agent was granted them
src/agents/repo.ts                 git worktree, commit and push for agents with tools
src/a2ui/                          protocol types, the catalog and its validator, surface state
src/a2ui/markdown.ts               the Markdown renderer behind `agent-mut render`
src/core/                          the flow model and the local store
src/github/                        `gh` wrapper, the issue sync and its automatic schedule
```

The catalog (`GET /a2ui/catalog.json`) is a subset of the A2UI basic catalog —
Text, Image, Row, Column, List, Card, Tabs, Divider, Button, TextField, CheckBox,
ChoicePicker — plus `Badge`, `KanbanColumn` and `KanbanCard`.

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

## Not in this version

- Agents that run commands (tests, builds). That needs a sandbox.
- Showing an issue's discussion inside agent-mut.
- Rules about which column a spec may move to.
- Deleting a spec from the interface.
- A2UI capability negotiation: the bundled renderer and the server share one catalog.
