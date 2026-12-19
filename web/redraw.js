// When the renderer redraws a surface, kept free of DOM globals so it can be tested.
// Messages only mark a surface dirty; one redraw per surface runs per frame, and not while a press is in progress
// (a node that is replaced between the press and the release of the mouse gets no click).

/** Deep equality for JSON values. */
export function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
}

/**
 * `schedule(fn)` runs fn on the next frame; `redraw(surface)` draws one surface; `setTimer`/`clearTimer` are the
 * timers. A press ends `grace` ms after its release (so the click has fired), or after `pressTimeout` ms
 * without a release, so that the UI cannot freeze.
 */
export function createRedrawQueue({ schedule, redraw, setTimer, clearTimer, pressTimeout = 2000, grace = 50 }) {
  const dirty = new Set();
  let scheduled = false;
  let pressing = false;
  let timer;

  const flush = () => {
    scheduled = false;
    if (pressing || dirty.size === 0) return;
    const surfaces = [...dirty];
    dirty.clear();
    for (const surface of surfaces) redraw(surface);
  };
  const request = () => {
    if (scheduled || pressing) return;
    scheduled = true;
    schedule(flush);
  };
  const stopTimer = () => {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  };
  const finish = () => {
    timer = undefined;
    pressing = false;
    if (dirty.size > 0) request();
  };

  return {
    /** Marks a surface for a redraw in this batch. */
    mark(surface) {
      dirty.add(surface);
      request();
    },
    /** Redraws a surface now (a tab change), and drops its pending redraw. */
    now(surface) {
      dirty.delete(surface);
      redraw(surface);
    },
    forget(surface) {
      dirty.delete(surface);
    },
    pressStart() {
      pressing = true;
      stopTimer();
      timer = setTimer(finish, pressTimeout);
    },
    pressEnd() {
      if (!pressing) return;
      stopTimer();
      timer = setTimer(finish, grace);
    },
    isPressing: () => pressing,
  };
}
