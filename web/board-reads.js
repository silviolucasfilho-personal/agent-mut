// Which answer of the Board's reads is drawn, kept free of DOM globals so it can be tested. Each read gets a rising
// number. An answer is drawn only when it is newer than the last one drawn, was asked with the window's current Done
// filter and start id, and was not asked before the last action got its answer (a moved card is not put back). While a
// card is dragged, the newest accepted answer waits.

/**
 * `current()` is `{ done, startId }` now; `request(asked)` reads the board and answers `{ status, body }`; `draw(body)`
 * draws it; `held()` says whether drawing has to wait; `stale()` is told of a 409.
 */
export function createBoardReads({ current, request, draw, held, stale }) {
  let count = 0;
  let drawn = 0;
  /** Reads up to this number were asked before an action was answered. */
  let outdated = 0;
  let waiting;

  const flush = () => {
    if (!waiting || held()) return;
    const { ticket, asked, body } = waiting;
    waiting = undefined;
    const now = current();
    if (ticket <= outdated || asked.done !== now.done || asked.startId !== now.startId) return;
    drawn = ticket;
    draw(body);
  };

  return {
    async read() {
      const ticket = ++count;
      const asked = current();
      let answer;
      try {
        answer = await request(asked);
      } catch {
        // The server cannot be reached: the stream says so, and the board is read again once it is back.
        return;
      }
      if (answer.status === 409) return stale();
      if (answer.status !== 200) return;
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
