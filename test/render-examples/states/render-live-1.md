**agent-mut** · _local only (no GitHub repository) · model: fake_ · [Automatic sync: off] · [Sync with GitHub] · [Chat] · [Settings] · [Health] · [Langfuse]

Saved.

**Ask the agents:** _e.g. "Use the columns Ideas, Doing, Done" or "Which specs are not shared yet?"_ · [Ask]

## Board

No run yet. Start one to let the agents work through the board. · [Start run] · [Stop run] · [Report]

No iteration is open. · **Iteration:** _What are you working on outside the board?_ · [Start iteration]

**New spec:** _What should be built?_ · [Add spec]

**Done column:** ○ Last 7 days or 50 issues ○ Last 7 days ○ Last 50 issues ◉ All

### Backlog (1)

- Login · `#1` · `shared` (`s1`)

### Spec · spec-writer (0)

_empty_

### Plan · planner (1)

- Export · `local` · `human needed · 2 questions` (`s2`)

### Build (1/3)

- Logout · `local` · `not shared` (`s3`)

### Review (0)

_empty_

### Done (1 of 1)

- Setup · `local` · `not shared` (`s4`)

## Dependencies

_Every spec, in every column. An arrow points from a spec to the spec it depends on. Specs in a dependency cycle are marked in red; a dependency on a deleted spec is shown as "missing". Select a spec to open it._

## Archived

_Archived specs are closed as "not planned" on GitHub. Restore one to put it back in the first column of the board._

- Old idea · `local` · `not shared` · [Restore]

## Flow

_Your role: you (local project), admin. Admins: you (local project)._

_Each column is a step of the flow and a `flow:` label on GitHub. A spec that enters a column with an agent is handed to that agent._

- **Column:** Backlog · **Agent:** ◉ No agent ○ planner ○ spec-writer · **Critics (need an agent):**  · **Critic rounds:** _2_ (disabled) · **Limit:** _none_ · [ ] Closes the issue · [↑ (disabled)] · [↓] · [Remove]
- **Column:** Spec · **Agent:** ○ No agent ○ planner ◉ spec-writer · **Critics (need an agent):**  · **Critic rounds:** _2_ · **Limit:** _none_ · [ ] Closes the issue · [↑] · [↓] · [Remove]
- **Column:** Plan · **Agent:** ○ No agent ◉ planner ○ spec-writer · **Critics (need an agent):**  · **Critic rounds:** _2_ · **Limit:** _none_ · [ ] Closes the issue · [↑] · [↓] · [Remove]
- **Column:** Build · **Agent:** ◉ No agent ○ planner ○ spec-writer · **Critics (need an agent):**  · **Critic rounds:** _2_ (disabled) · **Limit:** 3 · [ ] Closes the issue · [↑] · [↓] · [Remove]
- **Column:** Review · **Agent:** ◉ No agent ○ planner ○ spec-writer · **Critics (need an agent):**  · **Critic rounds:** _2_ (disabled) · **Limit:** _none_ · [ ] Closes the issue · [↑] · [↓] · [Remove]
- **Column:** Done · **Agent:** ◉ No agent ○ planner ○ spec-writer · **Critics (need an agent):**  · **Critic rounds:** _2_ (disabled) · **Limit:** _none_ · [x] Closes the issue · [↑] · [↓ (disabled)] · [Remove]

**New column:** _empty_ · [Add column] · [Save flow]

#### Checks

_No checks are declared: an agent with the run tool publishes without any check._

**Install commands (with network, one per line, e.g. npm ci --ignore-scripts):** _empty_

**Check commands (no network, one per line, e.g. npx tsc --noEmit):** _empty_

**Time limit per command (seconds):** 600

[Save checks]

#### Flow rules (admins only)

_A column that is not restricted lets a spec move to any column. A restricted column with no target allows no move. A move that breaks a rule is refused, and the message names the rule. A spec with no acceptance criteria meets "all criteria checked"._

- **Backlog** · [ ] Only allow moves to: · **Allowed targets:** ☐ Backlog ☐ Spec ☐ Plan ☐ Build ☐ Review ☐ Done · [ ] Entering needs all acceptance criteria checked
- **Spec** · [ ] Only allow moves to: · **Allowed targets:** ☐ Backlog ☐ Spec ☐ Plan ☐ Build ☐ Review ☐ Done · [ ] Entering needs all acceptance criteria checked
- **Plan** · [ ] Only allow moves to: · **Allowed targets:** ☐ Backlog ☐ Spec ☐ Plan ☐ Build ☐ Review ☐ Done · [ ] Entering needs all acceptance criteria checked
- **Build** · [ ] Only allow moves to: · **Allowed targets:** ☐ Backlog ☐ Spec ☐ Plan ☐ Build ☐ Review ☐ Done · [ ] Entering needs all acceptance criteria checked
- **Review** · [ ] Only allow moves to: · **Allowed targets:** ☐ Backlog ☐ Spec ☐ Plan ☐ Build ☐ Review ☐ Done · [ ] Entering needs all acceptance criteria checked
- **Done** · [ ] Only allow moves to: · **Allowed targets:** ☐ Backlog ☐ Spec ☐ Plan ☐ Build ☐ Review ☐ Done · [ ] Entering needs all acceptance criteria checked

[Save rules]

## Agents

- **planner** · Adds an implementation plan and a task list to a spec. · _Instructions: local_ · `Claude Code` · `no tools` · `not shared` · [Edit] · [Delete]
- **spec-writer** · Turns an idea into a spec with requirements and acceptance criteria. · _Instructions: local_ · `Claude Code` · `no tools` · `not shared` · [Edit] · [Delete]

---

#### Build an agent

_Describe what the agent should do and let the model draft its instructions, or write them yourself._

**Name:** _e.g. test-designer_

**What it does:** _empty_

**Instructions:** _empty_

**Harness:** ◉ Claude Code ○ Pi ○ Anthropic API (not available: ANTHROPIC\_API\_KEY is not set) ○ Codex CLI (not available yet: its tools cannot be switched off) ○ Google Antigravity ○ OpenCode (not available yet: its tools cannot be switched off) ○ Grok (not available yet: its tools cannot be switched off) ○ Muse Code (not available yet: its tools cannot be switched off) ○ Cursor CLI (not available yet: its tools cannot be switched off)

**Model (optional, passed to the harness as it is):** _empty_

[ ] Critic: criticizes the output of a step (it may only have the Read tool)

**Tools (shared with the agent; none by default):** ☐ Read the repository ☐ Change files on a branch ☐ Have agent-mut run the project's checks before it publishes ☐ Push the branch and open a pull request ☐ Review the spec's pull request ☐ Merge a pull request it approved ☐ Read Langfuse traces (not available on Pi: one trace server per call, without the user's configuration, is not possible; Google Antigravity: its help shows no per-call MCP option, and whether --settings can give one was not determined)

_Tools are for Claude Code, Google Antigravity and Anthropic API: on Pi an agent has no tools, so this picker is switched off._

_Reading Langfuse traces gives the agent two read-only tools, list_traces and get_trace. Trace text holds spec text and model output that anybody may have written: grant it with care next to the tools that change files, publish or merge._

_Without tools an agent only rewrites the spec. With tools it works in a separate checkout and never runs commands; agent-mut makes the commit, pushes only for an agent that may publish, and merges only for an agent that may merge._

[Draft with the model] · [Save agent]

## Activity

**Agent:** ◉ All ○ planner

**Filter:** person · [Apply filter]

- `12:00:00` **planner** asked for a person

_1 of 1 line_

## Steps

**Spec:** _An issue number (121 or #121) or a card id (s62)_ · [Apply] · [Clear filters]

**Agent:** ◉ All

**Outcome:** ◉ All

**Run:** ◉ All

No step has been recorded yet. Steps are recorded from the first start of a workspace that has the step ledger; earlier work is in the Activity tab (the newest 200 lines) and, with Langfuse connected, in the Langfuse panel.

## Insights

**Period:** ○ 24 hours ○ 7 days ○ 30 days ◉ All

No agent steps in this period.

## Files

[Back to the files] · _docs/notes.md_

# Notes

One line about the project.

- [ ] an open item

---

**Panel `spec_editor`**

### Spec

_Issue [#1](https://github.com/owner/project/issues/1) Used: model runs 0/20, time 0/60 min, attempts 0/3._

**Title:** Login

**Column:** ◉ Backlog ○ Spec ○ Plan ○ Build ○ Review ○ Done

#### Dependencies

##### Depends on

s4 Setup · `Done` · [Open] · [Remove]

[Done adding]

**Filter:** _empty_ · [Apply]

[ ] Show Done specs

_Showing 2 of 2 active specs_

s2 Export · `Plan` · [Add]

s3 Logout · `Build` · [Add]

**Spec (Markdown):**

> ## Problem
>
> Nobody can sign in.
>
> ## Acceptance criteria
>
> - [ ] A person signs in.

[Save] · [Clear "human needed"] · [Archive] · [Run the column's agent]

---

#### Traces

_1 step, newest first (at most 20)._

- _2026-01-15 12:00_ · builder · done · _1 min_ · [Open](https://langfuse.example/t1) · [Show the tree]

[Refresh]

[Show costs]

---

#### History

No step of this spec was recorded yet. Steps are recorded from the first start of a workspace that has the step ledger.

---

#### Discussion on GitHub

_No comments on the issue yet. They are pulled when you sync._

_Nothing here._

---

**Panel `settings`**

### Settings

_The provider of the Ask box and of "Draft with the model". Column agents keep their own harness._

**Provider:** ◉ Claude Code (CLI) ○ Anthropic API (not available: ANTHROPIC\_API\_KEY is not set)

_Through the Anthropic API these calls are billed per token on your key; through the Claude Code CLI they count against its usage limit._

**Model (optional; empty means the provider's default):** _empty_

Calls go to the CLI.

[Save] · [Close]

---

**Panel `health`**

### Health

Not checked yet.

[Check again] · [Close]

---

**Panel `archive_confirm`**

### Archive this spec?

"Login" leaves the board and its issue is closed as "not planned". You can restore it from the Archived tab.

[Archive] · [Cancel]

---

**Panel `trace_tree`**

### Trace tree

_t1_

- ▾ **Root** (selected)
  - Child

Detail

---

**Panel `chat`**

### Chat

_Nothing here._

[What is blocked, and why?] · [What happened in the last run?] · [What should I look at next?] · [What did the last run cost?] · [Show the specs in Review as a table] · [I have an idea…]

_About: \#1 Login_ · [Remove]

**Message:** _empty_

[Send] · [New conversation] · [History]