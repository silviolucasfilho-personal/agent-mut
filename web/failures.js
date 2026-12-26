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

const CUSTOMIZE = ['screens.customize', 'screens.preview', 'screens.apply', 'screens.retry', 'screens.discard'];

/** The chat and Customize show what came of their actions themselves. */
const isQuiet = (name) => name.startsWith('chat.') || CUSTOMIZE.includes(name);

const textIn = (value) => (typeof value === 'string' && value.trim() !== '' ? value : undefined);

export function createFailures() {
  /** place -> { text, seq, stream?, under? } */
  const places = new Map();
  /** action id -> { place, quiet, answered, resulted, shown?, entry? } */
  const actions = new Map();
  let seq = 0;
  let outage = false;
  /** Identical reports merge within one window; each handover closes it. */
  let mergeWindow = 0;
  let waiting = [];

  const put = (place, text) => {
    const entry = { text, seq: ++seq };
    places.set(place, entry);
    return entry;
  };

  const queue = (text) => {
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

    /** A write of the status line by the server: only a text that starts with ⚠ is a failure. */
    status(line) {
      if (typeof line !== 'string' || !line.startsWith('⚠')) return;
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
      actions.set(id, { place, quiet: isQuiet(name), answered: false, resulted: false });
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

    /** The stream has an error: said once per outage. */
    streamError() {
      if (outage) return;
      outage = true;
      unreachable(STATUS);
    },

    /** The stream is open: ends the outage and returns the waiting reports. */
    streamOpen() {
      outage = false;
      return take();
    },

    /** The end of the write of a report: one that was not written waits for the next handover. */
    written(report, ok) {
      if (!ok) waiting.push(report);
    },
  };
}
