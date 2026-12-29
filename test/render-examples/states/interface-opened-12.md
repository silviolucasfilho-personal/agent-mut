**agent-mut** · _local only (no GitHub repository) · model: fake_ · [Automatic sync: off → `sync.auto {}`] · [Sync with GitHub → `sync.run {}`] · [Chat → `chat.open {}`] · [Settings → `settings.open {}`] · [Health → `doctor.run {}`] · [Langfuse → `langfuse.open {}`]

Ready.

**Ask the agents:** _e.g. "Use the columns Ideas, Doing, Done" or "Which specs are not shared yet?"_ · [Ask → `chat.send {"text":"","from":"header"}`]

## Agents

_Only an admin can change agents. You can still change the tools of an agent here; others apply a change you share only once an admin edits the issue of the agent._

- **planner** · Adds an implementation plan and a task list to a spec. · _Instructions: local_ · `Claude Code` · `no tools` · `not shared` · [Edit → `agent.edit {"name":"planner"}`] · [Delete → `agent.delete {"name":"planner"}`]
- **spec-writer** · Turns an idea into a spec with requirements and acceptance criteria. · _Instructions: local_ · `Claude Code` · `no tools` · `not shared` · [Edit → `agent.edit {"name":"spec-writer"}`] · [Delete → `agent.delete {"name":"spec-writer"}`]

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

[Draft with the model → `agent.draft {"name":"","description":""}`] · [Save agent → `agent.save {"name":"","description":"","instructions":"","tools":{"@path":"/agentDraft/tools"},"critic":false,"harness":{"@path":"/agentDraft/harness"},"model":""}`]