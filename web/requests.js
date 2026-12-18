// The pills of the A2UI actions still waiting for an answer, kept free of DOM globals so they can be tested.
// An action that is not answered after SLOW_AFTER_MS gets a pill in #request-stack, with a spinner and its name;
// the pill goes when the request settles, whether it succeeds or fails.

/** A request still pending after this many milliseconds is slow and gets a pill. */
export const SLOW_AFTER_MS = 300;

/** While a slow request is pending, the pills are drawn again this often, so that their elapsed time moves. */
export const TICK_MS = 1000;

/** The label of a pill: the action's name, then `name · Ns` once a whole second has passed. */
export function formatRequestLabel(name, elapsedMs) {
  const seconds = Math.floor(elapsedMs / 1000);
  return seconds >= 1 ? `${name} · ${seconds}s` : name;
}

/**
 * Tracks the pending requests and draws their pills. `stack` is the #request-stack element (or null, then nothing
 * is drawn), `root` the element that gets `--request-stack-offset` (the stack's height plus 8px, or 0px when it is
 * hidden), `now` the clock and `timers` the setTimeout/setInterval functions to use.
 */
export function createRequestTracker({ doc, stack, root, now = Date.now, timers = globalThis }) {
  let nextId = 0;
  /** id -> { id, name, startedAt, slow, timer }, in start order. */
  const active = new Map();
  /** id -> { pill, label }: the pills on screen, so that a redraw only changes their label text. */
  const pills = new Map();
  let interval = null;

  function render() {
    if (!stack) return;
    const slow = [...active.values()].filter((entry) => entry.slow);
    const slowIds = new Set(slow.map((entry) => entry.id));
    for (const [id, { pill }] of pills) {
      if (slowIds.has(id)) continue;
      pill.remove();
      pills.delete(id);
    }
    // Requests turn slow in start order, so appending a new pill keeps the oldest one first (at the bottom).
    for (const entry of slow) {
      let shown = pills.get(entry.id);
      if (!shown) {
        const pill = doc.createElement('div');
        pill.className = 'request-pill';
        const spinner = doc.createElement('span');
        spinner.className = 'spinner';
        spinner.setAttribute('aria-hidden', 'true');
        const label = doc.createElement('span');
        pill.append(spinner, label);
        stack.append(pill);
        shown = { pill, label };
        pills.set(entry.id, shown);
      }
      const text = formatRequestLabel(entry.name, now() - entry.startedAt);
      if (shown.label.textContent !== text) shown.label.textContent = text;
    }
    stack.hidden = slow.length === 0;
    root?.style.setProperty('--request-stack-offset', stack.hidden ? '0px' : `${stack.offsetHeight + 8}px`);
    if (slow.length > 0 && interval === null) {
      interval = timers.setInterval(render, TICK_MS);
    } else if (slow.length === 0 && interval !== null) {
      timers.clearInterval(interval);
      interval = null;
    }
  }

  /** Runs `request()` and returns its result; while it is pending, it counts as an active request named `name`. */
  async function track(name, request) {
    const entry = { id: ++nextId, name, startedAt: now(), slow: false, timer: null };
    active.set(entry.id, entry);
    entry.timer = timers.setTimeout(() => {
      if (!active.has(entry.id)) return;
      entry.slow = true;
      render();
    }, SLOW_AFTER_MS);
    try {
      return await request();
    } finally {
      timers.clearTimeout(entry.timer);
      active.delete(entry.id);
      render();
    }
  }

  return { track, render, active };
}
