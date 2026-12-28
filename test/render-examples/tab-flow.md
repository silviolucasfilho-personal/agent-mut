**agent-mut** · _local only (no GitHub repository) · model: fake_ · [Automatic sync: off] · [Sync with GitHub] · [Chat] · [Settings] · [Health] · [Langfuse]

Ready.

**Ask the agents:** _e.g. "Use the columns Ideas, Doing, Done" or "Show a table of the specs that are not shared"_ · [Ask]

## Flow

[Customize]

_Your role: reading from GitHub…_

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

_read from .agent-mut (the workspace is not running)_
