**agent-mut** · _local only (no GitHub repository) · model: fake_ · [Automatic sync: off → `sync.auto {}`] · [Sync with GitHub → `sync.run {}`] · [Chat → `chat.open {}`] · [Settings → `settings.open {}`] · [Health → `doctor.run {}`] · [Langfuse → `langfuse.open {}`]

Ready.

**Ask the agents:** _e.g. "Use the columns Ideas, Doing, Done" or "Which specs are not shared yet?"_ · [Ask → `chat.send {"text":"","from":"header"}`]

## Board

Run run-1 finished: no reason recorded · 1/1 specs · 1 agent runs · 2s · budget model runs 0/200, time 0.0/8 h · [Start run → `run.start {}`] · [Stop run → `run.stop {}`] · [Report → `run.report {}`]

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