// Which failures the page shows and where, kept free of DOM globals so it can be tested (see docs/errors.md). A place
// holds at most one failure: the status line (STATUS) or a key of a control. Progress and success messages do not
// come here, so they never remove a failure. It also reads the answers to actions, tracks an outage of the connection
// and holds the reports that could not reach the server until they can be written to the Activity log.

/** The place of the status line. */
export const STATUS = '';

export const CONNECTION_LOST =
  'The connection to the app was lost because the server could not be reached. It is not known whether your last change was applied. Check that the app is running, then check the screen before you try again.';

/** A copy of `unexpectedFailure({ outcome: 'unknown' }).text` of src/core/failures.ts; a test checks that they match. */
export const UNEXPECTED = 'Something went wrong. An unexpected error occurred. It is not known whether anything changed. Try again, and check the server log if it happens again.';

const CUSTOMIZE = ['screens.customize', 'screens.preview', 'screens.retry', 'screens.discard'];

/**
 * The controls of the header and the Ask box that send an action of the chat (header.js). The chat does not show a
 * message that it did not take, so a refusal stands next to them.
 */
const HEADER_OF_CHAT = ['app|ask_button|', 'app|chat_button|'];

/** The chat of the panel host (chat-input.js) explains a refusal beside the pressed control, as every panel does. */
const inChatPanel = (place) => place.startsWith('panel-chat|');

/** The chat and Customize show what came of their actions themselves, but for the Save of a preview (`screens.apply`). */
const isQuiet = (name, place) => (name.startsWith('chat.') && !HEADER_OF_CHAT.includes(place) && !inChatPanel(place)) || CUSTOMIZE.includes(name);

const textIn = (value) => (typeof value === 'string' && value.trim() !== '' ? value : undefined);

/**
 * Keeps one element per failure: `notes` is a Map of place -> { text, node } that stays between draws, so that an
 * unchanged failure keeps its node (and with it the focus and a press in progress). Removes the nodes of what is gone
 * or says something else, and returns `{ place, node }` for each failure of `list`, for the caller to put in place.
 */
export function keepNotes(notes, list, create) {
  const texts = new Map(list.map((failure) => [failure.place, failure.text]));
  for (const [place, note] of notes) {
    if (texts.get(place) === note.text) continue;
    note.node.remove();
    notes.delete(place);
  }
  return list.map((failure) => {
    if (!notes.has(failure.place)) notes.set(failure.place, { text: failure.text, node: create(failure) });
    return { place: failure.place, node: notes.get(failure.place).node };
  });
}

export function createFailures() {
  /** place -> { text, seq, stream?, under? } */
  const places = new Map();
  /** action id -> { place, quiet, answered, resulted, shown?, entry? } */
  const actions = new Map();
  let seq = 0;
  let outage = false;
  /** During an outage: another tab has the stream, and it is the one that logs the lost connection. */
  let loggedElsewhere = false;
  /** The last write of the status line, and the last one that was a failure. */
  let lastLine;
  let lastFailureLine;
  /** Identical reports merge within one window; each handover closes it. */
  let mergeWindow = 0;
  let waiting = [];

  const put = (place, text) => {
    const entry = { text, seq: ++seq };
    places.set(place, entry);
    return entry;
  };

  const queue = (text) => {
    if (loggedElsewhere && text === CONNECTION_LOST) return;
    if (!waiting.some((report) => report.text === text && report.window === mergeWindow)) waiting.push({ text, window: mergeWindow });
  };

  const take = () => {
    const reports = waiting;
    waiting = [];
    mergeWindow++;
    return reports;
  };

  const unreachable = (place) => {
    put(place, CONNECTION_LOST);
    queue(CONNECTION_LOST);
  };

  /** The status line held `text` only until its action was known: what it displaced comes back. */
  const claim = (text) => {
    const held = places.get(STATUS);
    if (!held?.stream || held.text !== text) return;
    if (held.under) places.set(STATUS, held.under);
    else places.delete(STATUS);
  };

  /** One failure per action: a server text takes the place of the unexpected-failure text, and nothing else is added. */
  const fail = (action, serverText) => {
    if (action.shown === 'server') return;
    if (serverText !== undefined) claim(serverText);
    if (action.shown === undefined) action.entry = put(action.place, serverText ?? UNEXPECTED);
    else if (serverText === undefined) return;
    // Closed, cleared or displaced since: the entry is in no place, and nothing is shown again.
    else action.entry.text = serverText;
    action.shown = serverText === undefined ? 'placeholder' : 'server';
  };

  const prune = (id, action) => {
    if (action.answered && (action.resulted || action.quiet)) actions.delete(id);
  };

  return {
    /** The failures to show, each `{ place, text }`. */
    list: () => [...places].map(([place, entry]) => ({ place, text: entry.text })),

    /** A failure that does not come from the answer to an action. */
    report(place, text) {
      put(place, text);
      if (outage) queue(text);
    },

    /** A request that is not an action and could not reach the server. */
    unreachable,

    /**
     * The status line of the server, from a write or (`written` false) from a snapshot: only a text that starts with
     * ⚠ is a failure. The same failure is not reported again when it comes back after an empty line, which is how
     * `agent-mut act` restores it, or when a snapshot repeats it.
     */
    status(line, written = true) {
      if (typeof line !== 'string') return;
      const previous = lastLine;
      lastLine = line;
      if (!line.startsWith('⚠')) return;
      const again = line === lastFailureLine && (previous === '' || (!written && previous === line));
      lastFailureLine = line;
      if (again) return;
      const text = line.replace(/^⚠\s*/, '');
      // Shown already, next to a control or in the status line.
      if ([...places.values()].some((entry) => entry.text === text)) return;
      const under = places.get(STATUS);
      if (under) delete under.under;
      Object.assign(put(STATUS, text), { stream: true, under });
    },

    close(place) {
      places.delete(place);
    },

    /** The person acts on a control again: its failure goes. */
    act(place) {
      if (place !== STATUS) places.delete(place);
    },

    /** After a render: a failure of a control that is not on screen moves to the status line. The later one wins. */
    fallback(onScreen) {
      for (const [place, entry] of [...places]) {
        if (place === STATUS || onScreen(place)) continue;
        places.delete(place);
        const held = places.get(STATUS);
        if (!held || held.seq < entry.seq) places.set(STATUS, entry);
      }
    },

    /** An action is sent from `place`. */
    send(id, place, name) {
      actions.set(id, { place, quiet: isQuiet(name, place), answered: false, resulted: false });
    },

    /**
     * The HTTP answer to the action: `{ reached: false }` or `{ reached: true, status, body }`, `body` undefined when
     * it could not be read. Returns the waiting reports to write to the Activity log.
     */
    answer(id, { reached, status, body }) {
      const action = actions.get(id);
      if (!reached) {
        actions.delete(id);
        unreachable(action?.place ?? STATUS);
        return [];
      }
      if (action) {
        const ok = status >= 200 && status < 300;
        const usable = body !== null && typeof body === 'object';
        const message = usable ? (textIn(body.failure) ?? textIn(body.error)) : undefined;
        if (!ok || !usable || message !== undefined) fail(action, message);
        action.answered = true;
        // A refused request is never dispatched: no result follows it.
        if (!ok) actions.delete(id);
        else prune(id, action);
      }
      return outage ? [] : take();
    },

    /** `actionResult` of the stream. Those of other tabs and windows are not known here and are ignored. */
    result({ id, applied, failure }) {
      const action = actions.get(id);
      if (!action) return;
      action.resulted = true;
      if (!action.quiet && (textIn(failure) !== undefined || !applied)) fail(action, textIn(failure));
      prune(id, action);
    },

    /**
     * The stream has an error: said once per outage. `own`: this tab has the stream. The tabs that share the stream of
     * another one show the message and leave the Activity log to that tab, so that one outage makes one entry. A tab
     * that takes over the stream during the outage logs it, as the tab that had it may be gone.
     */
    streamError(own = true) {
      if (!outage) {
        outage = true;
        loggedElsewhere = !own;
        // An action that failed just before the stream did is the same loss.
        if (!own) waiting = waiting.filter((report) => report.text !== CONNECTION_LOST || report.window !== mergeWindow);
        unreachable(STATUS);
      } else if (own && loggedElsewhere) {
        loggedElsewhere = false;
        queue(CONNECTION_LOST);
      }
    },

    /** The stream is open: ends the outage and returns the waiting reports. */
    streamOpen() {
      outage = false;
      loggedElsewhere = false;
      return take();
    },

    /** The end of the write of a report: one that was not written waits for the next handover. */
    written(report, ok) {
      if (!ok) waiting.push(report);
    },
  };
}
