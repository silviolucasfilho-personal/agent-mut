**agent-mut** · _local only (no GitHub repository) · model: fake_ · [Automatic sync: off → `sync.auto {}`] · [Sync with GitHub → `sync.run {}`] · [Chat → `chat.open {}`] · [Settings → `settings.open {}`] · [Health · 1 failed → `doctor.run {}`] · [Langfuse → `langfuse.open {}`]

Saved *the* flow.

**Ask the agents:** Show a table · [Ask → `chat.send {"text":"Show a table","from":"header"}`]

## Board

No run yet. Start one to let the agents work through the board. · [Start run → `run.start {}`] · [Stop run → `run.stop {}`] · [Report → `run.report {}`]

No iteration is open. · **Iteration:** _What are you working on outside the board?_ · [Start iteration → `iteration.start {"title":""}`]

**New spec:** _What should be built?_ · [Add spec → `spec.create {"title":""}`]

**Done column:** ◉ Last 7 days or 50 issues ○ Last 7 days ○ Last 50 issues ○ All → `spec.doneFilter {"mode":{"@path":"/doneFilter"}}`

### Backlog (1) — move a card here → `spec.move {"column":"backlog","card":"<card id>"}`

- Login · `#1` · `shared` (`s1`) → `spec.open {"id":"s1"}`

### Spec · spec-writer (0) — move a card here → `spec.move {"column":"spec","card":"<card id>"}`

_empty_

### Plan · planner (1) — move a card here → `spec.move {"column":"plan","card":"<card id>"}`

- Export · `local` · `human needed · 2 questions` (`s2`) → `spec.open {"id":"s2"}`

### Build (1/3) — move a card here → `spec.move {"column":"build","card":"<card id>"}`

- Logout · `local` · `not shared` (`s3`) → `spec.open {"id":"s3"}`

### Review (0) — move a card here → `spec.move {"column":"review","card":"<card id>"}`

_empty_

### Done (1 of 1) — move a card here → `spec.move {"column":"done","card":"<card id>"}`

- Setup · `local` · `not shared` (`s4`) → `spec.open {"id":"s4"}`

## Dependencies

_Every spec, in every column. An arrow points from a spec to the spec it depends on. Specs in a dependency cycle are marked in red; a dependency on a deleted spec is shown as "missing". Select a spec to open it._

## Archived

_Archived specs are closed as "not planned" on GitHub. Restore one to put it back in the first column of the board._

- Old idea · `local` · `not shared` · [Restore → `spec.restore {"id":"s5"}`]

## Flow

_Your role: reading from GitHub…_

_Each column is a step of the flow and a `flow:` label on GitHub. A spec that enters a column with an agent is handed to that agent._

- **Column:** Backlog · **Agent:** ◉ No agent ○ checker ○ planner ○ spec-writer · **Critics (need an agent):** ☐ checker · **Critic rounds:** _2_ (disabled) · **Limit:** _none_ · [ ] Closes the issue · [↑ (disabled)] · [↓ → `flow.down {"id":"backlog","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [Remove → `flow.remove {"id":"backlog","columns":{"@path":"/flow/columns"},"fromTab":true}`]
- **Column:** Spec · **Agent:** ○ No agent ○ checker ○ planner ◉ spec-writer · **Critics (need an agent):** ☐ checker · **Critic rounds:** _2_ · **Limit:** _none_ · [ ] Closes the issue · [↑ → `flow.up {"id":"spec","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [↓ → `flow.down {"id":"spec","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [Remove → `flow.remove {"id":"spec","columns":{"@path":"/flow/columns"},"fromTab":true}`]
- **Column:** Plan · **Agent:** ○ No agent ○ checker ◉ planner ○ spec-writer · **Critics (need an agent):** ☑ checker · **Critic rounds:** 3 · **Limit:** _none_ · [ ] Closes the issue · [↑ → `flow.up {"id":"plan","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [↓ → `flow.down {"id":"plan","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [Remove → `flow.remove {"id":"plan","columns":{"@path":"/flow/columns"},"fromTab":true}`]
- **Column:** Build · **Agent:** ◉ No agent ○ checker ○ planner ○ spec-writer · **Critics (need an agent):** ☐ checker · **Critic rounds:** _2_ (disabled) · **Limit:** 3 · [ ] Closes the issue · [↑ → `flow.up {"id":"build","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [↓ → `flow.down {"id":"build","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [Remove → `flow.remove {"id":"build","columns":{"@path":"/flow/columns"},"fromTab":true}`]
- **Column:** Review · **Agent:** ◉ No agent ○ checker ○ planner ○ spec-writer · **Critics (need an agent):** ☐ checker · **Critic rounds:** _2_ (disabled) · **Limit:** _none_ · [ ] Closes the issue · [↑ → `flow.up {"id":"review","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [↓ → `flow.down {"id":"review","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [Remove → `flow.remove {"id":"review","columns":{"@path":"/flow/columns"},"fromTab":true}`]
- **Column:** Done · **Agent:** ◉ No agent ○ checker ○ planner ○ spec-writer · **Critics (need an agent):** ☐ checker · **Critic rounds:** _2_ (disabled) · **Limit:** _none_ · [x] Closes the issue · [↑ → `flow.up {"id":"done","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [↓ (disabled)] · [Remove → `flow.remove {"id":"done","columns":{"@path":"/flow/columns"},"fromTab":true}`]

**New column:** _empty_ · [Add column → `flow.add {"title":"","columns":{"@path":"/flow/columns"},"fromTab":true}`] · [Save flow → `flow.save {"columns":{"@path":"/flow/columns"},"fromTab":true}`]

#### Checks

_Install: npm ci. Checks: npx tsc --noEmit; npm test. Time limit 30 seconds per command._

**Install commands (with network, one per line, e.g. npm ci --ignore-scripts):**

> npm ci

**Check commands (no network, one per line, e.g. npx tsc --noEmit):**

> npx tsc --noEmit
> npm test

**Time limit per command (seconds):** 30

[Save checks → `checks.save {"install":"npm ci","commands":"npx tsc --noEmit\nnpm test","timeoutSeconds":"30"}`]

#### Flow rules (admins only)

_A column that is not restricted lets a spec move to any column. A restricted column with no target allows no move. A move that breaks a rule is refused, and the message names the rule. A spec with no acceptance criteria meets "all criteria checked"._

- **Backlog** · [x] Only allow moves to: · **Allowed targets:** ☐ Backlog ☑ Spec ☐ Plan ☐ Build ☐ Review ☐ Done · [ ] Entering needs all acceptance criteria checked
- **Spec** · [ ] Only allow moves to: · **Allowed targets:** ☐ Backlog ☐ Spec ☐ Plan ☐ Build ☐ Review ☐ Done · [ ] Entering needs all acceptance criteria checked
- **Plan** · [ ] Only allow moves to: · **Allowed targets:** ☐ Backlog ☐ Spec ☐ Plan ☐ Build ☐ Review ☐ Done · [ ] Entering needs all acceptance criteria checked
- **Build** · [ ] Only allow moves to: · **Allowed targets:** ☐ Backlog ☐ Spec ☐ Plan ☐ Build ☐ Review ☐ Done · [ ] Entering needs all acceptance criteria checked
- **Review** · [ ] Only allow moves to: · **Allowed targets:** ☐ Backlog ☐ Spec ☐ Plan ☐ Build ☐ Review ☐ Done · [ ] Entering needs all acceptance criteria checked
- **Done** · [ ] Only allow moves to: · **Allowed targets:** ☐ Backlog ☐ Spec ☐ Plan ☐ Build ☐ Review ☐ Done · [x] Entering needs all acceptance criteria checked

[Save rules → `rules.save {"rows":{"@path":"/flow/rules"}}`]

## Agents

- **checker** · Checks *it* · _Instructions: local_ · `Claude Code` · `tools: read` · `not shared` · [Edit → `agent.edit {"name":"checker"}`] · [Delete → `agent.delete {"name":"checker"}`]
- **planner** · Adds an implementation plan and a task list to a spec. · _Instructions: local_ · `Claude Code` · `no tools` · `not shared` · [Edit → `agent.edit {"name":"planner"}`] · [Delete → `agent.delete {"name":"planner"}`]
- **spec-writer** · Turns an idea into a spec with requirements and acceptance criteria. · _Instructions: local_ · `Claude Code` · `no tools` · `not shared` · [Edit → `agent.edit {"name":"spec-writer"}`] · [Delete → `agent.delete {"name":"spec-writer"}`]

---

#### Build an agent

_Describe what the agent should do and let the model draft its instructions, or write them yourself._

**Name:** tester

**What it does:** Tests

**Instructions:**

> Line one.
>
> # Two

**Harness:** ○ Claude Code ◉ Pi ○ Anthropic API (not available: ANTHROPIC\_API\_KEY is not set) ○ Codex CLI (not available yet: its tools cannot be switched off) ○ Google Antigravity ○ OpenCode (not available yet: its tools cannot be switched off) ○ Grok (not available yet: its tools cannot be switched off) ○ Muse Code (not available yet: its tools cannot be switched off) ○ Cursor CLI (not available yet: its tools cannot be switched off)

**Model (optional, passed to the harness as it is):** m_1

[x] Critic: criticizes the output of a step (it may only have the Read tool)

**Tools (shared with the agent; none by default):** ☑ Read the repository ☑ Change files on a branch ☐ Have agent-mut run the project's checks before it publishes ☐ Push the branch and open a pull request ☐ Review the spec's pull request ☐ Merge a pull request it approved ☐ Read Langfuse traces (not available on Pi: one trace server per call, without the user's configuration, is not possible; Google Antigravity: its help shows no per-call MCP option, and whether --settings can give one was not determined)

_Tools are for Claude Code, Google Antigravity and Anthropic API: on Pi an agent has no tools, so this picker is switched off._

_Reading Langfuse traces gives the agent two read-only tools, list_traces and get_trace. Trace text holds spec text and model output that anybody may have written: grant it with care next to the tools that change files, publish or merge._

_Without tools an agent only rewrites the spec. With tools it works in a separate checkout and never runs commands; agent-mut makes the commit, pushes only for an agent that may publish, and merges only for an agent that may merge._

[Draft with the model → `agent.draft {"name":"tester","description":"Tests"}`] · [Save agent → `agent.save {"name":"tester","description":"Tests","instructions":"Line one.\n\n# Two","tools":{"@path":"/agentDraft/tools"},"critic":true,"harness":{"@path":"/agentDraft/harness"},"model":"m_1"}`]

## Activity

**Agent:** ◉ All ○ planner

**Filter:** _Text in the agent, the message or the trace id_ · [Apply filter → `activity.filter {"text":"","agent":{"@path":"/activityFilter/agent"}}`]

- `12:00:00` **planner** asked for a person

_1 of 1 line_

## Steps

**Spec:** _An issue number (121 or #121) or a card id (s62)_ · [Apply → `steps.filter {"spec":"","agent":{"@path":"/stepsFilter/agent"},"outcome":{"@path":"/stepsFilter/outcome"},"run":{"@path":"/stepsFilter/run"}}`] · [Clear filters → `steps.clear {}`]

**Agent:** ◉ All → `steps.filter {"spec":"","agent":{"@path":"/stepsFilter/agent"},"outcome":{"@path":"/stepsFilter/outcome"},"run":{"@path":"/stepsFilter/run"}}`

**Outcome:** ◉ All → `steps.filter {"spec":"","agent":{"@path":"/stepsFilter/agent"},"outcome":{"@path":"/stepsFilter/outcome"},"run":{"@path":"/stepsFilter/run"}}`

**Run:** ◉ All → `steps.filter {"spec":"","agent":{"@path":"/stepsFilter/agent"},"outcome":{"@path":"/stepsFilter/outcome"},"run":{"@path":"/stepsFilter/run"}}`

No step has been recorded yet. Steps are recorded from the first start of a workspace that has the step ledger; earlier work is in the Activity tab (the newest 200 lines) and, with Langfuse connected, in the Langfuse panel.

## Insights

**Period:** ○ 24 hours ◉ 7 days ○ 30 days ○ All → `insights.period {"period":{"@path":"/insights/period"}}`

No agent steps in this period.

## Files

[.agent-mut/agents/checker.md → `files.open {"path":".agent-mut/agents/checker.md"}`]

[.agent-mut/agents/planner.md → `files.open {"path":".agent-mut/agents/planner.md"}`]

[.agent-mut/agents/spec-writer.md → `files.open {"path":".agent-mut/agents/spec-writer.md"}`]

[.agent-mut/specs/s1.md → `files.open {"path":".agent-mut/specs/s1.md"}`]

[.agent-mut/specs/s2.md → `files.open {"path":".agent-mut/specs/s2.md"}`]

[.agent-mut/specs/s3.md → `files.open {"path":".agent-mut/specs/s3.md"}`]

[.agent-mut/specs/s4.md → `files.open {"path":".agent-mut/specs/s4.md"}`]

[.agent-mut/specs/s5.md → `files.open {"path":".agent-mut/specs/s5.md"}`]

[docs/notes.md → `files.open {"path":"docs/notes.md"}`]