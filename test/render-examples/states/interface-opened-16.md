**agent-mut** · _local only (no GitHub repository) · model: fake_ · [Automatic sync: off → `sync.auto {}`] · [Sync with GitHub → `sync.run {}`] · [Chat → `chat.open {}`] · [Settings → `settings.open {}`] · [Health → `doctor.run {}`] · [Langfuse → `langfuse.open {}`]

Ready.

**Ask the agents:** _e.g. "Use the columns Ideas, Doing, Done" or "Which specs are not shared yet?"_ · [Ask → `chat.send {"text":"","from":"header"}`]

## Steps

**Spec:** _An issue number (121 or #121) or a card id (s62)_ · [Apply → `steps.filter {"spec":"","agent":{"@path":"/stepsFilter/agent"},"outcome":{"@path":"/stepsFilter/outcome"},"run":{"@path":"/stepsFilter/run"}}`] · [Clear filters → `steps.clear {}`]

**Agent:** ◉ All → `steps.filter {"spec":"","agent":{"@path":"/stepsFilter/agent"},"outcome":{"@path":"/stepsFilter/outcome"},"run":{"@path":"/stepsFilter/run"}}`

**Outcome:** ◉ All → `steps.filter {"spec":"","agent":{"@path":"/stepsFilter/agent"},"outcome":{"@path":"/stepsFilter/outcome"},"run":{"@path":"/stepsFilter/run"}}`

**Run:** ◉ All → `steps.filter {"spec":"","agent":{"@path":"/stepsFilter/agent"},"outcome":{"@path":"/stepsFilter/outcome"},"run":{"@path":"/stepsFilter/run"}}`

No step has been recorded yet. Steps are recorded from the first start of a workspace that has the step ledger; earlier work is in the Activity tab (the newest 200 lines) and, with Langfuse connected, in the Langfuse panel.