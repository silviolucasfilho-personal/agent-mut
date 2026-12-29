# The panel host: what the server does for it (#460)

The lists that the pull request of #460 names. The browser's panel host (`web/panels.js`) shows Settings, Health,
Langfuse, the trace tree, the run report, the spec panel and the archive confirmation.

The spec panel and its confirmation (`web/spec-panel.js`, part 3c2 of #449) read the `spec` area and send their actions
with the host mark and `context.id`. A spec that is deleted, or archived while shown, closes the panel with the
not-found message, unless something of it is typed or picked and not saved; one that was archived when the panel opened
is shown, as the renderer's editor does.

The server still builds its `spec_editor` and `spec_answers` surfaces, which the browser does not draw: automatic sync
and unmarked requests read them (see *What still reads the server's copy of the open spec*). The host keeps them in step
(`tellSpec` of `web/renderer.js`). `spec.open` and `spec.create` open them
as before; after a link of a panel and after a restart the panel sends `spec.open` or `spec.edit` itself; closing it
sends `surface.close` with `context.spec`, which closes the server's surface only while it shows that spec, also when a
close that the server did not take is sent again.

The header, the status line and the Ask box are the shell's (`web/header.js`): they read the `header` area, and the
renderer does not draw the server's copy of them.

## The Ask box and screens

The header's Ask box sends `chat.send` with `from: "header"` and the host mark. Those two together make a message
text-only: the model is offered no screen (no screen rules, no `screen` in the schema) and has `screenOnly` instead.
`screenOnly`, or a screen returned anyway, is answered "The Ask box cannot create screens." (no existing text of the
project said this), and nothing else of that answer is kept. The mark stays with a message that waits in the queue and
on *Try again*. The answer and its proposals, with *Apply* and *Dismiss*, are in the chat panel.

The chat panel's field and suggestions send the host mark without `from: "header"`: the model may answer with a screen,
which is kept in the conversation, but none is opened and the panel shows none. Callers whose screens still open:
`agent-mut act chat.send` and `agent-mut chat` (also with `from: "header"`), MCP, and `assistant.prompt`.

## Opening a second panel

Recorded from the surfaces as the renderer drew them; the host does the same.

| Already open | Opened | Result |
|---|---|---|
| any modal (spec, answers, archive, a host panel, chat in a narrow window) | another panel | stacks on top |
| docked chat (wide window) | another panel | the panel is a modal over the page, the chat stays beside the board |
| a panel | the same panel again | replaces it, on top |

Only the chat docks; the host's other panels are always modal. Escape closes the topmost modal only. The renderer's
panels had no Tab trap and no focus return; the host's panels have both.

The host shows the chat (part 3d, `chatPanel` of `web/chat-input.js`) and can dock it. Docked,
it is in the column beside the board, is no modal, and has *Resize chat* (a separator: drag it, or Left and Right for
20 px, Home for 300 px, End for 800 px), *Open as window* and *Close panel*. As a modal it has *Dock* (not at 900 px or
narrower, where it is always a modal) and *Close panel*. Open, docked and width are the window's own (`web/dock.js`); a
new window starts with the open state and width the browser kept last. A window that is narrowed or widened past 900 px
places a docked chat anew, under the dialogs that are open.

A removed *About* chip is the window's own too: `chat.removeContext` counts for the window that sent it, which names
itself to the `chat` area with `?window=`. `chat.accept` and `chat.dismiss` of the panel send the `conversation` it
shows, and are refused when that is no longer the current one.

## Entry points of the host's panels

| Panel | Entry points |
|---|---|
| chat | header button `chat.open`; `/` and Ctrl/Cmd+K; the Ask box once its message is accepted; Customize's *Open the chat* and its hand-off |
| Settings | header button `settings.open`; the assistant's `openSettings` in an answer to this window |
| Health | header button `doctor.run` |
| Langfuse | header button `langfuse.open` |
| spec | a Board card and *Add spec*; the Dependencies, Steps and Insights tabs; a dependency's *Open*; the chat's and a generated screen's buttons (all by the `view` of the answer, but a dependency's link) |
| archive confirmation | *Archive* in the spec panel |
| trace tree | *Show the tree* in the spec panel and in the Langfuse panel (`spec.tree`) |
| run report | *Report* on the Board (`run.report`, opened by the `view` of its answer) |

All are also restored from the window's view state after a reload or a restart.

## Customize

The chat refuses a request to customize the chat, Settings, Health, Langfuse, the run report, the trace tree or the spec
panel ("spec panel", "spec editor" or "spec dialog") by name. The header, the status line and the Ask box never had a
Customize control. A stored customization of one of these panels (for the spec panel `spec-editor`, `answers` and
`archive`) is applied neither in the browser nor by `agent-mut render`; its file stays as it is.

## The host mark

A request of the panel host, and of the Ask box, is an action with `"host": true` beside `name` and `context` in
`POST /a2ui/message`. The command line, MCP and the A2UI controls never send it. An id in `context` is not the mark. Without it, every action
behaves as before.

A refusal of a spec action, `chat.accept` or `chat.dismiss` with the mark and an `id` (nothing applied) goes to the
sending window in `actionResult.failure` only, not to the status line, which every window shows. It is still logged in
Activity.

## View changes

An applied action that has an `id` answers with `actionResult { id, applied, view? }`. `view` is
`{ "open": panel, "id"?, "full"? }` or `{ "close": panel, "id"? }`. Panels: `spec`, `answers` (the spec panel showing
the answer form), `archive`, `settings`, `health`, `langfuse`, `run_report`, `trace_tree`. Only the window that knows
the action's id applies it. A close acts only on a panel showing that id. The JSON API's stream carries it (see *What
the browser takes from the JSON API's stream*).

Every server-side open, close or switch of a panel or of the shown spec. `test/panel-host-api.test.ts` tests each row;
it does not repeat the rows that share their code (`langfuse.push`, a move by `assistant.prompt`):

| Action | Server call | `view` |
|---|---|---|
| `spec.create` (unless `open: false`) | `openSpec` | open `spec` |
| `spec.open` | `openSpec` (editor or answer form) | open `spec` |
| `spec.edit` | `openEditor` | open `spec`, `full` |
| `spec.answer` | closes the answer form | close `answers` |
| `spec.clear` | the flush closes the answer form | close `answers` |
| `spec.move`, `spec.save`, `chat.accept`, `assistant.prompt` that move a marked spec | the flush closes the answer form | close `answers` |
| `spec.archive` | `confirmArchive` | open `archive` |
| `spec.archiveConfirm` | closes the confirmation; the flush closes the editor | close `spec` |
| `spec.tree` | `showTraceTree` | open `trace_tree` |
| `settings.open`, `assistant.prompt` with `openSettings` | `openSettings` | open `settings` |
| `settings.save` | closes Settings | close `settings` |
| `doctor.run` | `showHealth` | open `health` |
| `langfuse.open`; `langfuse.push`, `langfuse.traces` while closed and without the host mark | `openLangfuse` | open `langfuse` |
| `run.report` | creates the report surface | open `run_report` |
| `surface.close` of a panel | `closeSurface` | close that panel |

`doctor.run` and `langfuse.open` answer when their checks or reads end. The host has to open these two on the press and
not on the late `view`, or a panel closed meanwhile would come back.

A view that comes after the action was answered goes on the stream on its own, as `actionView { id, view }` with
the id of that action. This is `openSettings` in a chat answer (the Ask box included): the message is accepted before
it is answered. A message that waited in the queue keeps the id of the window that sent it.

The one case that only exists in the chat's own code, which stays on the A2UI path: Customize from the chat
(`openCustomize`). It opens the field of the saved screen that is open, else of the tab in view; never of a panel of the
host.

Not request-driven, so no `view`: a panel whose spec was archived or deleted, or whose mark another process cleared.
The host has to notice these from what it reads.

Not panels of this list: the Screens tab, saved and generated screens, and the screens of user-built agents. The chat
opens by `view` `chat` or on the press.
There is no "iteration panel" in the code: an iteration is started and ended in the Board's row.

## The server's selected spec, panel or trace, and how the id now arrives

| Use | With the host mark |
|---|---|
| `spec.run`, `release`, `clear`, `archive`, `archiveConfirm`, `save`, `answer`, `keepMine`, `takeTheirs` | `context.id`; none of them consulted the selection to find the spec |
| `spec.answer` closing the server's answer form | only when it shows that spec |
| `spec.archive` creating the confirmation | none is created |
| `spec.keepMine`, `takeTheirs`: unsaved dependencies of the open editor | `context.dependencies`, the window's selection |
| `spec.traces`, `spec.traceCosts` (`PANEL_NOT_OPEN`, `readTraces`) | `context.id`; read into the `issueTraces` area |
| `spec.tree` | `context.trace`; read into the `traceTree` area |
| `spec.treeSelect` (the selected node) | not sent: the selection is the window's, and every node of the area has its detail |
| `spec.depToggle`, `depFilter`, `depAdd`, `depRemove` (`PANEL_NOT_OPEN`) | **not sent**: picker and selection are the window's, read with `?depFilter`, `showDone`, `depSel` of the `spec` area and saved with `spec.save` `dependencies`. The guard is unchanged |
| `run.report` | `context.id` |
| `chat.send` with the mark (the chat context) | `context.spec`, the window's open spec; none when left out or unknown. It stays with a message that waits in the queue and on *Try again* |
| `chat.send` without the mark (`agent-mut act`, `agent-mut chat`, MCP), Customize's `customizeAbout` | unchanged: the server's selection |
| Automatic sync's `editing` | unchanged: the server's selection |

## What still reads the server's copy of the open spec

`Dashboard.editingSpec` and, for the answer form, `answeringSpec`. The chat panel and the Ask box read neither.

- **Automatic sync** (`editing` in `src/server.ts`): leaves the spec alone while a browser is connected.
- **Unmarked chat requests** (`Dashboard.chatContext` without a name): `chat.send` of `agent-mut act`, `agent-mut chat`
  and MCP, and the context line of the server's chat panel (which `agent-mut render` writes).
- **Customize** (`Dashboard.customizeAbout`): the hand-off to the chat from the `spec-editor` or `answers` screen.
- **Unmarked spec actions:** the dependency picker's `PANEL_NOT_OPEN` guard, the unsaved dependencies of `spec.keepMine`
  and `takeTheirs`, and `spec.traces` and `spec.traceCosts`.
- **`surface.close` with `context.spec`** and a host `spec.answer`: they close the server's panel only when it shows that
  spec.
- **`agent-mut render`, `agent-mut status` and the MCP render tool** (`Dashboard.held`): which panels are open and, for
  the spec panel, the picker, the traces read and the conflict note (see below).

`tellSpec` (`web/renderer.js`) is still there, against the spec of part 3d, which asked to remove it: it opens and closes
the server's copy after a restart, a dependency link and a close, which automatic sync goes by. The chat no longer needs it.

The server's copy of what is open is plain state (`src/agents/open-state.ts`); the server's surfaces keep their data in
it. The command line and MCP read it from `GET /api/snapshot` and send their actions to `POST /api/message`, whose answer
with `?wait=1` holds the action's `result { applied, failure? }`. They request no `/a2ui/` path; a workspace that has no
`/api/snapshot` is of an earlier version and they say to restart it. Automatic sync counts a page connected to
`/api/stream` or to the A2UI stream.

## What `agent-mut render` shows

`src/markdown/` writes the header, the tabs and the panels from the workspace's state, with the functions of
`src/agents/views/state.ts` that the areas of the JSON API use. `Dashboard.held` hands it what only the running process
knows. The Screens tab, saved and generated screens and agent screens are still converted from the server's components
(`src/a2ui/markdown.ts`, joined in `src/cli/written.ts`).

The panels are the server's copy, not the state of a browser window:

| In a browser window | `agent-mut render` |
|---|---|
| the chat or Settings opens or closes | no change: the window tells the server nothing |
| Health, Langfuse, the trace tree or the run report opens | shows it: what the window sends to read it also opens the server's copy |
| Health, Langfuse, the trace tree or the run report closes | still shows it, until `agent-mut act surface.close` or a restart |
| the spec panel or the answer form opens or closes | follows (`tellSpec`); a close counts only while the server shows that spec |
| the archive confirmation opens or closes | no change: none is created for the host |

A message of the Ask box that is accepted opens the server's chat, so `render` shows the chat from then on. With several
windows, the server's copy is what the last one that told it something left.

## What A2UI still draws in the browser

`web/renderer.js` draws these from the server's components; every other surface of the workspace is in `HOSTED_SURFACES`.

| What | Removed by |
|---|---|
| the Screens tab, with the saved screens and its Customize controls | part 5 |
| open saved screens (`gen_*`), with their Customize controls | part 5 |
| generated screens (`gen_*`) of `assistant.prompt`, `agent-mut chat`, `act chat.send` and MCP, with *Save screen* | part 5 |
| the screens of user-built agents (`agent_*`, an agent's `interface`) | part 5 |
| `HtmlFrame` pages inside those screens | part 5 |

From the A2UI stream the browser also still takes, besides those surfaces: the results of the actions whose fields are
forms of them, the news that the connection is lost or back, and the start id of a restarted app. Removing the stream
has to replace the last two.

## What the browser takes from the JSON API's stream

| What | How |
|---|---|
| the result of an action | an event `actionResult { id, applied, failure?, view? }` |
| a panel that a late answer opens | an event `actionView { id, view }` |
| status line changes | an event `status`, one per write, and `status` of the `header` area |
| request pills and the "generating" loader | `pendingActions` and `generating` of the `header` area |
| the Board's change signal | an event that names `board`, or a spec |
| the app's frame and its tabs | the `app` area, `{ tabs: [{ id, title }] }`; a tab that the browser does not draw is the app surface's component `id` |
| the agent that "Draft with the model" wrote | `draft` of the `agents` area |

The events of actions are kept for a minute and sent again to a new connection, so that an action posted while the
stream is being opened again is still answered; a page takes each once. The status line is not sent again: a new
connection reads it. The A2UI stream still carries `actionResult` for `agent-mut act`.

## Areas added

`header`, `health`, `langfuse`, `issueTraces` (`?id=`) and `traceTree` (`?trace=`); `runs` gained `choices` and
`lines`, `settings` gained `current` and each provider's `unavailable`, `spec` takes `depSel`. The text answer and the
proposals of the Ask box are in the `chat` area, which already had them. For the chat component (part 3d), `chat` also
takes `?spec=` and gained `about` (the context of that window's next message), `savedScreens`, `idea` and, per message,
`opened` and `hadScreen` (the answer had a generated screen, which the area does not hold).

Drafted saves: `spec.save`, `spec.answer` and `settings.save` take `base`. `createOnly`: none to add, since the only
drafted form that creates a named item is New agent, which has it.
