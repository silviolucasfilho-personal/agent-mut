**agent-mut** · _local only (no GitHub repository) · model: fake_ · [Automatic sync: off → `sync.auto {}`] · [Sync with GitHub → `sync.run {}`] · [Chat → `chat.open {}`] · [Settings → `settings.open {}`] · [Health → `doctor.run {}`] · [Langfuse → `langfuse.open {}`]

Ready.

**Ask the agents:** _e.g. "Use the columns Ideas, Doing, Done" or "Which specs are not shared yet?"_ · [Ask → `chat.send {"text":"","from":"header"}`]

## Flow

_Your role: reading from GitHub…_

_Each column is a step of the flow and a `flow:` label on GitHub. A spec that enters a column with an agent is handed to that agent._

- **Column:** Backlog · **Agent:** ◉ No agent ○ planner ○ spec-writer · **Critics (need an agent):**  · **Critic rounds:** _2_ (disabled) · **Limit:** _none_ · [ ] Closes the issue · [↑ (disabled)] · [↓ → `flow.down {"id":"backlog","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [Remove → `flow.remove {"id":"backlog","columns":{"@path":"/flow/columns"},"fromTab":true}`]
- **Column:** Spec · **Agent:** ○ No agent ○ planner ◉ spec-writer · **Critics (need an agent):**  · **Critic rounds:** _2_ · **Limit:** _none_ · [ ] Closes the issue · [↑ → `flow.up {"id":"spec","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [↓ → `flow.down {"id":"spec","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [Remove → `flow.remove {"id":"spec","columns":{"@path":"/flow/columns"},"fromTab":true}`]
- **Column:** Plan · **Agent:** ○ No agent ◉ planner ○ spec-writer · **Critics (need an agent):**  · **Critic rounds:** _2_ · **Limit:** _none_ · [ ] Closes the issue · [↑ → `flow.up {"id":"plan","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [↓ → `flow.down {"id":"plan","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [Remove → `flow.remove {"id":"plan","columns":{"@path":"/flow/columns"},"fromTab":true}`]
- **Column:** Build · **Agent:** ◉ No agent ○ planner ○ spec-writer · **Critics (need an agent):**  · **Critic rounds:** _2_ (disabled) · **Limit:** 3 · [ ] Closes the issue · [↑ → `flow.up {"id":"build","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [↓ → `flow.down {"id":"build","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [Remove → `flow.remove {"id":"build","columns":{"@path":"/flow/columns"},"fromTab":true}`]
- **Column:** Review · **Agent:** ◉ No agent ○ planner ○ spec-writer · **Critics (need an agent):**  · **Critic rounds:** _2_ (disabled) · **Limit:** _none_ · [ ] Closes the issue · [↑ → `flow.up {"id":"review","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [↓ → `flow.down {"id":"review","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [Remove → `flow.remove {"id":"review","columns":{"@path":"/flow/columns"},"fromTab":true}`]
- **Column:** Done · **Agent:** ◉ No agent ○ planner ○ spec-writer · **Critics (need an agent):**  · **Critic rounds:** _2_ (disabled) · **Limit:** _none_ · [x] Closes the issue · [↑ → `flow.up {"id":"done","shown":{"@path":"/flow/shown"},"columns":{"@path":"/flow/columns"},"fromTab":true}`] · [↓ (disabled)] · [Remove → `flow.remove {"id":"done","columns":{"@path":"/flow/columns"},"fromTab":true}`]

**New column:** _empty_ · [Add column → `flow.add {"title":"","columns":{"@path":"/flow/columns"},"fromTab":true}`] · [Save flow → `flow.save {"columns":{"@path":"/flow/columns"},"fromTab":true}`]

#### Checks

_No checks are declared: an agent with the run tool publishes without any check._