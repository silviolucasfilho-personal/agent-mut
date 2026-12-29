### Spec

_Issue [#1](https://github.com/owner/project/issues/1) An agent is working on it. Used: model runs 4/20, time 3/60 min, attempts 0/3._

#### Conflict: this spec and its issue were both changed

Differs: Title, Text, Dependencies

##### Mine

Login

## Problem

Nobody *can* sign in.
Depends on: #2, #99

---

##### Theirs (the issue)

Log \*in\*

Theirs

with #marks

[Keep mine → `spec.keepMine {"id":"s1","title":"Login","body":"## Problem\n\nNobody *can* sign in.\nDepends on: #2, #99","loaded":{"@path":"/spec/loaded"},"column":{"@path":"/spec/columnSel"}}`] · [Take theirs → `spec.takeTheirs {"id":"s1","title":"Login","body":"## Problem\n\nNobody *can* sign in.\nDepends on: #2, #99","loaded":{"@path":"/spec/loaded"},"column":{"@path":"/spec/columnSel"}}`]

The hidden block of the issue is damaged or of an unknown version. The local fields are kept; Keep mine replaces the block.

[Keep mine → `spec.keepMine {"id":"s1"}`]

Refused: \*try\* again.

_builder · call-model · edit\_file src/a\_b.ts · 0 min_

_[Traces of this issue](https://langfuse.example/session) · 0 steps traced on this machine_

**Title:** Login

**Column:** ◉ Backlog ○ Spec ○ Plan ○ Build ○ Review ○ Done

#### Dependencies

##### Depends on

s999 (missing) · `missing` · [Remove → `spec.depRemove {"id":"s1","dep":"s999"}`]

s2 Export · `Plan` · [Open → `spec.open {"id":"s2"}`] · [Remove → `spec.depRemove {"id":"s1","dep":"s2"}`]

\#2 Second \*one\* (from the text) · `Backlog` · [Open → `spec.open {"id":"s6"}`]

\#99 (not a spec of this workspace) (from the text) · `missing`

##### Blocks

s7 Blocked · `Build` · [Open → `spec.open {"id":"s7"}`]

[Done adding → `spec.depToggle {"id":"s1"}`]

**Filter:** o · [Apply → `spec.depFilter {"id":"s1","filter":"o","showDone":true}`]

[x] Show Done specs

_Showing 2 of 3 specs_

s3 Logout · `Build` · [Add → `spec.depAdd {"id":"s1","dep":"s3"}`]

s7 Blocked · `Build` · [Add → `spec.depAdd {"id":"s1","dep":"s7"}`]

**Spec (Markdown):**

> ## Problem
>
> Nobody *can* sign in.
> Depends on: #2, #99

[Save → `spec.save {"id":"s1","title":"Login","body":"## Problem\n\nNobody *can* sign in.\nDepends on: #2, #99","column":{"@path":"/spec/columnSel"},"dependencies":{"@path":"/spec/depSel"},"loaded":{"@path":"/spec/loaded"}}`] · [Clear "human needed" → `spec.clear {"id":"s1"}`] · [Release claim → `spec.release {"id":"s1"}`] · [Archive → `spec.archive {"id":"s1"}`] · [Run the column's agent → `spec.run {"id":"s1"}`]

---

#### History

_2 steps · 1 not successful · 3 min · 1.2k tokens in / 300 out · $0.50_

Recorded since 2026-01-15 12:00:00 UTC

_2026-01-15 12:00:00_ · tester · _build_ · `failed` · _2 min_ · _model calls: 2_ · _tokens: – in / – out_ · _cost: –_

_checks failed \| twice\_over_

_2026-01-15 12:00:00_ · builder · _build_ · `done` · _2 min_ · _model calls: 2_ · _tokens: 1.2k in / 300 out_ · _cost: $0.50_

_–_

_trace `abc123`_ · [Open](https://langfuse.example/trace/abc123)

---

#### Discussion on GitHub

_Read-only: comments are pulled from the issue when you sync._

- _**ann** · agent · 2026-01-15T12:00:00.000Z_ · Looks *good* Really.
- _**critic** · agent · not posted yet_ · **x** (agent-mut critic): a finding