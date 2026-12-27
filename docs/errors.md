# Errors

How agent-mut words a failure, and where it shows and logs it. The messages are built by `src/core/failures.ts`.
Customize, the chat and the requests that would otherwise fail silently (an unusable answer of a model, an unknown
action, a missing item, a failure after some changes) follow this standard, and so do saving a screen, saving a preview
and opening a saved screen, and the refusals of the `spec`, `flow` (with budgets, rules, guardrails and checks),
`agents`, `assistant`, `chat` and settings actions, and so do a failed step of a column's agent or of a critic and a
failed action on an agent's screen. So do a member's refusal for lack of permission, a failure of GitHub in an action or
in a step of the Ask box, the `iteration` actions, the refusals of `sync` without a repository and of an action that a
generated screen may not send. So do the refusals of `agent-mut work`, and, over MCP too, the refusal of a hand-in
whose `inSession` differs from its take. So does a screen that cannot be opened in the listing of `agent-mut screens`.
Other failures still show their own messages until they are changed to follow it.

A failure of GitHub is a refused request when GitHub answered and refused (`src/github/failure.ts`), and GitHub not
reachable otherwise, including when `gh` is missing or not signed in. When an action or a step of the Ask box fails
this way and no change was recorded, a refusal reads "Nothing was changed." (except for `sync.run`, which writes as it goes), and GitHub not
reachable reads "It is not known whether anything changed.": a write may have arrived and only its reply been lost.

A sync, the GitHub Project, the posting of comments and the role line word a failure of GitHub the same way, after the
words that say what failed (`src/github/failure.ts`). "What was changed" names what had been written by then when that
is known. A sync writes as it goes, so what it reports, the outbox, the GitHub Project and the labels included, never
reads "Nothing was changed.": with no write to name, it reads "It is not known whether anything changed.", after a
refusal too (`syncText`). The role line, which a sync reports as well, reads the same. So do a merge of a pull request
and the review comment after an approval that did not merge.

A failed step shows the same message on the card, in the Activity log (after the spec's name) and in the issue comment.
"What was changed" names what the step had saved when it failed. A failure of GitHub that ends a step (a fetch, the
push of the reviewer's merge of the base, a `gh` call outside the publish and the merge), and a step that was stopped
on purpose or lost its claim, keep their own words for now.

A failed publish of the build step, also of work handed in by a session, follows the standard (`publishFailure`). It
names the push of the branch or the opening of the pull request, and reads as refused or as GitHub not reachable. "What
was changed" says what is kept: "The commit is kept on the local branch and is published at the next attempt." after a
failed push, "The branch is on GitHub and the pull request is not." after that. A refused push names its cause when
agent-mut can tell it (commits on GitHub that the local branch lacks, a protected path, no permission to push);
otherwise it names none and points to the server log. What `git` and `gh` printed goes to the server log only, not to
the outcome or the trace.

What the step saved includes what its critics and reruns follow: the new text of the spec, the check results, commits, a
push, a pull request, a posted review and a merge. These failures of a step follow the standard too:

- A listed critic that does not exist is a missing item (the agent), and an external one is a refused request.
- Checks that an error kept from running are an unexpected failure. The error goes to the server log.
- Something local that a person can put right (no git repository with a commit, a checkout with a detached HEAD) is a
  refused request whose reason says what to do.
- A harness of a list that is not available is logged as "X is not available; trying Y". Its error goes to the server
  log.

A validator says why it refuses by throwing a `Refusal` (`src/core/refusal.ts`) with a plain sentence. A model, a run
and a sync read that sentence as it is; an action's caller gets it as the reason of a refused request, or as a missing
item.

## The four parts

A failure message has four parts, in this order:

1. **What happened.**
2. **Why.**
3. **What was or was not changed.**
4. **What to do next.**

The text of a message is the four sentences joined by spaces.

## Plain words

- Every part is a full sentence in plain words.
- No internal ids (of a spec's card, a run, a claim, a component). A name that a person chose, such as the name of a
  screen or a column, may appear.
- No raw process details: no signal names, no milliseconds, no error text of a program or a library. "claude was
  stopped (SIGTERM) after 300000 ms" reads "The request took longer than 5 minutes."
- A kind of failure has one wording, whatever the harness or the path. Only the item, the name, the reason or the
  duration differs.

A time limit that is a whole number of minutes is said in minutes ("5 minutes", "1 minute"). Any other limit is said
in seconds ("30 seconds", "90 seconds"), rounded to the nearest whole second and never below "1 second".

## What was changed

| Outcome | Sentence |
| --- | --- |
| Nothing was changed | Nothing was changed. |
| The changes were made | The changes were made. |
| A request failed after some changes, which are named | This change was made: created the spec "Login". ("These changes were made: …; …." for several) |
| Some changes were made and others left out | Some changes were made and 2 changes were left out. ("1 change was left out" for one) |
| It is not known | It is not known whether anything changed. |
| Some changes are previewed and others left out | The other changes are previewed and not saved, and 1 change was left out. |
| Some changes are proposed and others left out | The other changes are proposed and wait for Apply, and 1 change was left out. |
| A stored customization is not applied | Nothing was changed, and the screen is shown without its customization. |
| A stored customization is applied in part | The rest of the customization is shown. |

A request that makes only some changes reads "Part of the request was not made.", then the reasons, the outcome and
"Ask again for the rest." A stored customization that is applied in part reads "Part of the customization of this screen
was not applied.", then how many parts are missing or changes could not be applied.

## The kinds of failure

Each example is a whole message.

**Refused request**

> The request was refused. The app does not accept the request as it was sent. Nothing was changed. Check what you
> asked for and try again.

With a reason, the second sentence is the reason (see *Reasons*). For an unknown action it is "The app does not know
this action."

**Invalid screen**

> The screen "Specs table" could not be built. The screen is too large. Nothing was changed. Try again, or ask for the
> screen in other words.

Without a name the first sentence is "The screen could not be built." Without a reason the second is "The screen did
not pass the checks."

**Missing item** (screen, flow column, preview or agent)

> The flow column "Review" was not found. It may have been removed or renamed, or it was never there. Nothing was
> changed. Look at what is there now and try again.

The first sentence is "The screen …", "The flow column …", "The preview …" or "The agent …", with the name in quotes, or
without one: "The screen was not found.", "That column was not found.", "The preview was not found.", "The agent was not
found."

**Model timeout**

> The model did not answer in time. The request took longer than 5 minutes. Nothing was changed. Try again, or ask for
> less at once.

With a limit in seconds: "The request took longer than 30 seconds." Without a known limit: "The request took too
long."

**Model unavailable or request failed** (also rejected credentials)

> The model request failed. The model was not available or did not accept the request. Nothing was changed. Run
> agent-mut doctor to check that the model is set up, then try again.

**Unreadable or empty model answer**

> The model gave no usable answer. Its answer was empty or could not be read. Nothing was changed. Try again, or ask in
> other words.

**Trace server failed** (a harness CLI could not use the trace tools of an agent granted `traces`)

> The trace server did not work. The harness could not use the tools that read Langfuse traces. Nothing was changed. Try
> again, and check the server log if it happens again.

**No permission** (what the app itself does not allow)

> The action was not allowed. The app does not permit you to do this. Nothing was changed. Ask an admin of the project
> to do it.

**GitHub not reachable**

> GitHub could not be reached. The connection failed or GitHub did not respond. It is not known whether anything
> changed. Check your network connection and try again.

**Unexpected failure** (anything that fits none of the above)

> Something went wrong. An unexpected error occurred. It is not known whether anything changed. Try again, and check
> the server log if it happens again.

For a lost connection the second sentence is "The connection to the app was lost."

## Reasons

The reasons of the validators (of a screen, a view or a list of changes) are put in plain words without ids, for
example a text component without its text reads "A part of the screen lacks a setting it needs." A reason that is not
recognised reads "The request did not pass the checks.", and the original goes to the server log.

## A page out of step with the app

A page sends the id of the app's start with each action. A server with another id refuses it without acting (HTTP 409):

> The request was refused. The app was restarted, or another project now runs at this address. Nothing was changed.
> Check what you asked for and try again.

This refusal is not written to the Activity log: nothing is written for it. An action that gets no answer within 10
seconds shows the lost-connection message, and an update of a panel that the page does not have shows the unexpected
failure. In each case the page then rebuilds itself from the server (`web/recover.js`).

## Full and partial failures

- A **full failure** means nothing was applied.
- A **partial failure** means a request applied some changes and left others out. It answers as a success that carries
  the result **and** a failure message. The browser shows that message next to the control that caused it, or in the
  status line when there is none.
- The command line prints the message to stderr and exits 0 for a partial failure, in `act` and every other command.
  It exits 1 only when nothing was applied.
- `act` waits for `actionResult` and has no time limit of its own. A connection that drops before it reads "The
  connection to the app was lost." with "It is not known whether anything changed."; a run that ends without a result,
  and an action that was not applied and has no message, read as an unexpected failure.
- When invalid proposed operations are dropped, the message says how many were left out and what happened to the valid
  ones.
- Whether an action was applied comes from the existing `actionResult {id, applied}` on the stream (`src/server.ts`,
  `Runtime.dispatch` in `src/agents/runtime.ts`), including `context.answer(false)` for a refusal without a throw.
  There is no second mechanism.
- For `chat.send`, applied means that the message was accepted. A failure after that is the chat's answer and does not
  change `applied`.

## Where failures are shown and logged

- A failure is shown in one place: next to the control that caused it, otherwise (including when that control is no
  longer on screen) in the status line. For a request typed in the chat, the chat answer itself carries the full
  message, with no "(see the status line)". A message of the chat that could not be sent (no connection, or an HTTP
  error) shows next to the Send button, whether Enter or the button sent it; a refusal that comes back as the result of
  a `chat.*` action shows where the app writes it (the chat's answer or the status line).
- It stays until the person dismisses it (a simple close control in the status line), acts again on that control, or,
  in the status line, a newer failure replaces it. Progress and success messages never replace it, and the same code
  never overwrites it.
- Every failure is written to the Activity log with the same text. Raw technical detail goes to the server log only.
- A failure of a stored customization is logged once per occurrence, not once per opening of the screen: redrawing or
  opening the screen again adds no line while the message stays the same. After the customization applies cleanly, is
  saved or is reset, a failure that comes back is logged again. A restart of the app logs it again too.
- No failure is silent. An empty or malformed model answer is a failure, never "Done."; so is an agent answer without
  `reply`, even if it made changes. A non-2xx answer to an action shows the server's message if it has one, otherwise
  the unexpected-failure message. A stream error says the connection was lost and what to do.
- The command line prints the same text to stderr, for `act` and all other commands. A failed command exits 1; partial
  failures follow the rules above. Wrong arguments and unknown actions are refused requests; usage help may follow.
- The server log is the stderr of the running workspace. A command that runs without one, and an uncaught exception in
  any command, print the public message only; with `AGENT_MUT_DEBUG=1` the raw detail follows it.
- A failure that the server holds (the status line, the messages of the chat, the notes of a customization) survives a
  page reload. Other failures on screen do not.
