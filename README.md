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
the column agents, the assistant and "Draft with the model".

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
  --port <n>  --repo <owner/name>  --no-github  --model <name>
```

The command line and a running workspace each load the state once: after
`spec new`, restart the workspace (or sync both) to see the new spec there.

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
5. **Ask for an interface.** *"Show a panel with the specs that are not shared
   yet."* The assistant answers with A2UI components, which are checked against the
   catalog before they reach the screen.
6. **Sync.** *Sync with GitHub* shares everything and pulls what others changed.

## How sharing works

| In agent-mut | On GitHub |
| --- | --- |
| A spec | An issue labelled `spec`; the issue body is the spec |
| The spec's column | The label `flow:<column id>`; the closing column closes the issue |
| An agent's comment | An issue comment |
| The flow | One issue labelled `agent-mut:flow`, with the definition in a JSON block |
| An agent | An issue labelled `agent-mut:agent`, with the definition in a JSON block |

Any issue you label `spec` on GitHub appears on the board at the next sync. Moving
it there is changing its `flow:` label. A local change that has not been shared yet
wins over the remote copy; otherwise the remote copy wins.

## Architecture

```
browser (web/renderer.js)          A2UI renderer: no application logic
   ▲  server-sent events: createSurface / updateComponents / updateDataModel / deleteSurface
   ▼  POST /a2ui/message: {"version":"1.0","action":{name, surfaceId, sourceComponentId, timestamp, context}}
src/server.ts                      loopback HTTP server
src/agents/runtime.ts              routes each action `<agent>.<verb>` to its agent
src/agents/builtin.ts              flow · spec · agent (the builder) · sync · assistant
src/agents/dashboard.ts            generates the interface from the flow, specs and agents
src/agents/llm.ts                  the model, through `claude -p` with every tool switched off
src/a2ui/                          protocol types, the catalog and its validator, surface state
src/core/                          the flow model and the local store
src/github/                        `gh` wrapper and the issue sync
```

The catalog (`GET /a2ui/catalog.json`) is a subset of the A2UI basic catalog —
Text, Image, Row, Column, List, Card, Tabs, Divider, Button, TextField, CheckBox,
ChoicePicker — plus `Badge`, `KanbanColumn` and `KanbanCard`.

### Safety

- The server listens on `127.0.0.1` only and refuses requests whose `Host` or
  `Origin` is not this machine, so a web page cannot drive your agents.
- Agents that use the model have no tools. They return JSON; agent-mut validates
  it and decides what to do with it. Spec text that comes from GitHub is passed to
  them as data.
- Generated interfaces can only use catalog components. Text is escaped before it
  is rendered.

## Development

```sh
npm install      # TypeScript and Node types, for the type check only
npm test
npm run typecheck
```

## Not in this version

- Agents with tools (reading the repository, opening pull requests).
- Showing an issue's discussion inside agent-mut.
- Syncing on its own; sync runs when you ask.
- Rules about which column a spec may move to.
- Deleting a spec from the interface.
- A2UI capability negotiation: the bundled renderer and the server share one catalog.
