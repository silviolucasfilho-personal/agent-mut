// Which answer of a browser tab's reads is drawn, kept free of DOM globals so it can be tested. Each read gets a rising
// number. An answer is drawn only when it is newer than the last one drawn, was asked with what the window asks for now
// (the Board's Done filter, another tab's filters, and the start id), and was not asked before the last action got its
// answer (a moved card is not put back). While a card is dragged, the newest accepted answer waits.

/** Copies of `unexpectedFailure({ outcome: 'nothing' })` of src/core/failures.ts; a test checks that they match. */
export const READ_FAILED = 'Something went wrong. An unexpected error occurred. Nothing was changed. Try again, and check the server log if it happens again.';
export const READ_LOST = 'Something went wrong. The connection to the app was lost. Nothing was changed. Try again, and check the server log if it happens again.';

/**
 * `current()` is what is asked for now, with `startId`; `request(asked)` reads the area and answers `{ status, body }`;
 * `draw(body)` draws it; `held()` says whether drawing has to wait; `stale()` is told of a 409; `failed(message)` is told
 * when the newest read got no answer to draw and none was drawn yet. With `replaces`, also when what was drawn answers
 * another question (another filter or file), which would otherwise stay on screen as the answer.
 */
export function createBoardReads({ current, request, draw, held, stale, failed, replaces = false, missing }) {
  let count = 0;
  let drawn = 0;
  /** What the drawn answer was asked with. */
  let drawnAsked = '';
  /** Reads up to this number were asked before an action was answered. */
  let outdated = 0;
  let waiting;

  const flush = () => {
    if (!waiting || held()) return;
    const { ticket, asked, body } = waiting;
    waiting = undefined;
    if (ticket <= outdated || JSON.stringify(asked) !== JSON.stringify(current())) return;
    drawn = ticket;
    drawnAsked = JSON.stringify(asked);
    draw(body);
  };

  /** What was drawn stays; the next change reads it again. */
  const fail = (ticket, message) => {
    if (ticket !== count || waiting) return;
    if (drawn === 0 || (replaces && drawnAsked !== JSON.stringify(current()))) failed(message);
  };

  return {
    async read() {
      const ticket = ++count;
      const asked = current();
      let answer;
      try {
        answer = await request(asked);
      } catch {
        // The server cannot be reached: the area is read again once the stream is back.
        return fail(ticket, READ_LOST);
      }
      if (answer.status === 409) return stale();
      if (answer.status === 404 && missing) return ticket === count ? missing() : undefined;
      if (answer.status !== 200) return fail(ticket, READ_FAILED);
      if (ticket <= drawn || ticket <= (waiting?.ticket ?? 0)) return;
      waiting = { ticket, asked, body: answer.body };
      flush();
    },
    /** An action was answered: what was asked before is not drawn. */
    outdate() {
      outdated = count;
    },
    /** Draws the answer that waited, when it may be drawn now. */
    flush,
  };
}
