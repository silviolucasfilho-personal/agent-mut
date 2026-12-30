// The help text of the agent-mut command line and the definitions of its options, as `parseArgs` takes them.
// `bin/agent-mut.ts` prints the one and parses with the other.

export const HELP = `agent-mut - spec-driven flows on GitHub issues

Usage:
  agent-mut [serve]              Start the local workspace and print its address
  agent-mut doctor [--json]      Check that this machine and workspace can do what the flow asks, and say what to fix;
                                 exits with 1 when a check fails. Run it first when something does not work
  agent-mut sync                 Share and pull specs, the flow and the agents through GitHub issues
  agent-mut rebuild [--push-history]  Recreate .agent-mut/ from GitHub (the workspace must not be running); clears
                                 nothing. --push-history also posts the old step and run records of this machine
  agent-mut project connect [number]  Show the board on a GitHub Project: link that one, or create one
  agent-mut local-paths          List the comments and reviews on GitHub that hold a local path of this machine; changes nothing
  agent-mut spec new <title>     Create a spec in the first column (reads the body from stdin when piped)
  agent-mut setup [--yes]        Choose the flow, the active columns and agents, who works each column, and the skills.
                                 On a terminal it asks, with the current values as defaults, lists the changes and asks
                                 once before it makes them. With --yes it asks nothing: the answers come from the options
                                 --flow <id>, --columns-on <ids>, --columns-off <ids>, --agents-on <names>,
                                 --agents-off <names>, --worker <column>=<agent|session> (repeatable; all=<worker> sets
                                 every column), --skills | --no-skills, --global (with --skills), or from JSON on stdin:
                                 {"flow": "short", "columns": {"<id>": true}, "agents": {"<name>": false},
                                  "workers": {"<column>": "session"}, "skills": true, "global": false}
                                 ("workers" may also be "agent" or "session" for every column). An option overrides
                                 the JSON; what is left out keeps its value. Without a terminal, close stdin or pass no
                                 input: --yes reads it to its end
  agent-mut status               Print the board
  agent-mut render               Print the interface as Markdown (from the running workspace when there is one)
  agent-mut act <action> [json]  Send an action, as a button of the interface would (context from the argument or stdin).
                                 A spec is named by its issue number ("12" or "#12"), or by its id on this machine (s3)
  agent-mut actions [<name>] [--json]  List every action with a one-line description; with a name, its input (--json: as a JSON Schema)
                                 and an example. A wrong input to "act" is refused with exit 1, naming the field and what was expected
  agent-mut mcp serve [--project <dir>]  Run an MCP server over stdio, for a coding harness, on this directory or <dir>
  agent-mut mcp install|uninstall [--harness <id>] [--global] [--dry-run]  Register that server with the harnesses on the
                                 PATH, or remove it (from every harness); --global uses the user files
  agent-mut bus peers|send|inbox|claim|release|lease|unlease|task_split|task_update|tasks [json] [--json]  Talk to the other sessions on this repository,
                                 through GitHub: list them, send '{"to": "all", "body": "..."}' (or from stdin), read
                                 '{"wait_ms": 30000}', claim or release a spec '{"spec": "#12"}', lease its files
                                 '{"spec": "#12", "paths": ["src/**"]}', split it into tasks and work on them
  agent-mut work next [--in-session]  List the specs this command line may take, as agent_mut_next_work does
  agent-mut work take <spec> [--in-session]  Claim a spec for 30 minutes and print its brief
  agent-mut work hand-in <spec> --claim <id> --summary <text> [--text-file <path>] [--in-session]  Hand the work in;
                                 with --in-session also --verdict approve|changes (a review) and --critics-file <path>
  agent-mut work give-up <spec> --claim <id> --reason <text>  Release the claim; the work is kept
  agent-mut config get [path]    Print the configuration as JSON: flow, rules, budgets, checks, guardrails, agents, settings.
                                 A secret is never printed, only whether it is set; with a path (budgets.spec) only that part
  agent-mut config set <path> <json>  Change one part (flow.columns, rules, budgets, checks, guardrails, agents.<name>,
                                 settings.assistant, flow.active) through the checks of the web app; a wrong value is refused and says what was expected
  agent-mut skill install [--harness <id>] [--global]  Write the agent-mut skill (with the table of actions generated from
                                 "agent-mut actions") and the agent-mut-work skill for each harness that has a skill or rules mechanism;
                                 --global also writes the home-directory files
  agent-mut chat [--new] [<message>]  Ask the chat and print the answer as Markdown (the message from the arguments
                                 or stdin); on a terminal without a message, a conversation: /new, /help, /exit
  agent-mut activity [--agent NAME] [--grep TEXT] [-n LIMIT] [--json]
                                 Print the lines of the activity log, newest first (60 by default)
  agent-mut iteration start <title> | end | status  Track work done outside the board as an issue labelled "iteration"
  agent-mut run [start|stop|status]  Let the agents work through the board on their own; stop it; show where it is
  agent-mut run report [id] [--json]  Print the report of a run (the last one without an id): merged, waiting, not started, totals
  agent-mut steps [--issue N | --card sN] [--agent NAME] [--run ID] [--outcome X] [-n LIMIT] [--json]
                                 List the steps of this machine and those read from GitHub, newest first (20 by default); works without Langfuse
  agent-mut insights [--days N] [--json]  Print how the agents are doing over the last N days (7 by default), from the ledger
  agent-mut langfuse push | status  Create the Langfuse prompt of every agent that has none; show whether each prompt matches its agent's instructions
  agent-mut langfuse traces [--issue N | --card sN] [--step NAME] [--run ID] [--outcome X] [--actor X] [-n LIMIT] [--cost]
                                 List the traces, newest first (20 by default); --cost also reads their costs
  agent-mut langfuse show --trace ID | --issue N --step NAME [--last]  Print the observation tree of one trace
  agent-mut langfuse web [--issue N | --trace ID | --run ID] [--open]  Print (and open) the Langfuse page

Options:
  --max-specs <n>    run start: most specs in one run (default 10)
  --max-rounds <n>   run start: most build-and-review rounds per spec (default 3)
  --max-parallel <n> run start: most specs worked on at the same time (default 1)
  --port <number>    Port for serve (default 4747)
  --repo <owner/name>  GitHub repository (default: the repository of the current directory)
  --no-github        Work without GitHub
  --dry-run          act, config set, spec new, sync, run start|stop, iteration start|end, langfuse push: run the checks,
                     print what would change in words and as a diff of the configuration, and change nothing;
                     mcp install|uninstall: print the file and the entry, and write nothing
  --no-auto-sync     Do not sync on its own in this run (serve, act, spec new)
  --sync-interval <seconds>  serve: time between automatic syncs (default 60, at least 15)
  --model <name>     Claude Code model for the agents (default: sonnet, or $AGENT_MUT_MODEL);
                     an agent that names its own model, or runs on Pi, uses that
  --tab <title>      render: only this tab (Board, Flow, Agents, Activity, Insights, Files)
  --file <path>      render: only this Markdown file of the project (path as --tab files lists it)
  --spec <issue|id>  render: only this spec, opened in the editor (the answer form when it waits for a person);
                     the issue number as 12 (or '#12', quoted for the shell), or the id on this machine (s3)
  --surface <id>     render: only this surface; act: the surface whose data {"@path": …} refers to (default app)
  --actions          render: show the action behind every button, card and column
  --data <pointer>   render: print the data at this JSON Pointer instead, as JSON
  --new              chat: start a new conversation first
  --harness <id>     skill install, mcp install|uninstall: only this harness (ids as in the agent settings)
  --global           skill install, setup: also write the file in the home directory; mcp install|uninstall: the user file
  --yes, --flow, --columns-on, --columns-off, --agents-on, --agents-off, --worker, --skills, --no-skills  setup: see above
  --project <dir>    mcp serve: the project to serve (default: the current directory)
  --in-session       work next|take|hand-in: this session does all the work of the card, reviews and critics included,
                     and agent-mut calls no model
  --claim <id>, --summary <text>, --reason <text>  work hand-in|give-up: the claim of the take, and what was done or why not
  --text-file <path>  work hand-in: the rewritten spec, or the text of a review
  --verdict <v>      work hand-in --in-session: approve or changes, for a review
  --critics-file <path>  work hand-in --in-session: a JSON list of {critic, verdict: pass|changes, text}
  --json             doctor: print the checks as a JSON list of {name, level, found, todo?}
  --outcome <text>   iteration end: what the work achieved, one paragraph; langfuse traces, steps: only this outcome
  --issue, --card, --step, --run, --actor, --trace, -n, --last, --open, --cost  langfuse traces | show | web: see above
  --agent <name>     activity: only the lines of this agent
  --grep <text>      activity: only the lines that hold this text (case ignored; plain text, not a pattern)
  --json             activity: each line as stored, one JSON object per line
  --agent <name>, --json  steps: only this agent's steps; print the entries as one JSON array
  --days <n>, --json insights: the last n days (default 7); print the figures as JSON
  -h, --help         Show this help

A command that fails says so on stderr and exits with 1. AGENT_MUT_DEBUG=1 also prints the raw detail.

Langfuse is on when LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and LANGFUSE_BASE_URL are set and
AGENT_MUT_LANGFUSE is not "off": every model call is traced, and the instructions of each agent are
copied to the Langfuse prompt agent-mut/<name>. Agents always run on the instructions of their issue: an edit
of the prompt changes nothing until it is copied into the agent. The keys are read from the environment only.
AGENT_MUT_TRACE_CONTENT=metadata sends no spec text, prompt, answer or output, only names, times,
models, usage, cost, ids and outcomes (default: full).

Agents can run through the Anthropic API when ANTHROPIC_API_KEY is set (model: the agent's own,
else $AGENT_MUT_API_MODEL, else claude-opus-5-5). The key is read from the environment only.
`;

export const OPTIONS = {
  port: { type: 'string', default: '4747' },
  repo: { type: 'string' },
  'no-github': { type: 'boolean', default: false },
  'no-auto-sync': { type: 'boolean', default: false },
  'dry-run': { type: 'boolean', default: false },
  'push-history': { type: 'boolean', default: false },
  'sync-interval': { type: 'string', default: '60' },
  model: { type: 'string' },
  'max-specs': { type: 'string' },
  'max-rounds': { type: 'string' },
  'max-parallel': { type: 'string' },
  tab: { type: 'string' },
  spec: { type: 'string' },
  file: { type: 'string' },
  surface: { type: 'string' },
  actions: { type: 'boolean', default: false },
  data: { type: 'string' },
  new: { type: 'boolean', default: false },
  harness: { type: 'string' },
  global: { type: 'boolean', default: false },
  project: { type: 'string' },
  json: { type: 'boolean', default: false },
  outcome: { type: 'string' },
  issue: { type: 'string' },
  card: { type: 'string' },
  step: { type: 'string' },
  run: { type: 'string' },
  actor: { type: 'string' },
  trace: { type: 'string' },
  limit: { type: 'string', short: 'n' },
  grep: { type: 'string' },
  last: { type: 'boolean', default: false },
  cost: { type: 'boolean', default: false },
  open: { type: 'boolean', default: false },
  agent: { type: 'string' },
  days: { type: 'string' },
  'in-session': { type: 'boolean', default: false },
  claim: { type: 'string' },
  summary: { type: 'string' },
  reason: { type: 'string' },
  'text-file': { type: 'string' },
  verdict: { type: 'string' },
  'critics-file': { type: 'string' },
  yes: { type: 'boolean' },
  flow: { type: 'string' },
  'columns-on': { type: 'string' },
  'columns-off': { type: 'string' },
  'agents-on': { type: 'string' },
  'agents-off': { type: 'string' },
  worker: { type: 'string', multiple: true },
  skills: { type: 'boolean' },
  'no-skills': { type: 'boolean' },
  help: { type: 'boolean', short: 'h', default: false },
} as const;
