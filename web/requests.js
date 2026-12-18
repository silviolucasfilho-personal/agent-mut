// The pills of slow requests, kept free of DOM globals so they can be tested. An action that runs 300 ms or more shows
// as a pill in #request-stack, at the bottom right, with a spinner, its name and the seconds it has run, until it has
// finished. The actions come from the app's `/pendingActions` (they run on the workspace after the POST has
// returned) and from the renderer's own posts.

/** How long a request runs before it shows: a fast click never flashes a pill. */
export const SLOW_AFTER_MS = 300;
/** How often the seconds of the pills go up. */
export const TICK_MS = 1000;
/** The space between the stack and #generating above it, as between two pills. */
const STACK_GAP_PX = 8;

const GLOBAL_TIMERS = {
  setTimeout: (run, ms) => globalThis.setTimeout(run, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
  setInterval: (run, ms) => globalThis.setInterval(run, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle),
  now: () => Date.now(),
};

/** The text of a pill: `sync.run · 4s`. A time before the start (another clock) counts as 0. */
export const elapsedLabel = (name, ms) => `${name} · ${Math.floor(Math.max(0, ms) / 1000)}s`;

/**
 * Keeps the pills of `host` (#request-stack): `startRequest` and `endRequest` for one request by key,
 * `syncPendingActions` for the list of the workspace (keyed `server:<id>`). `timers` replaces the timers and the
 * clock (`setTimeout`, `clearTimeout`, `setInterval`, `clearInterval`, `now`). Each change sets `hidden` on `host`
 * and `--request-stack-offset` on `doc.documentElement`: the height of the stack and a gap, or `0px` when it is empty.
 */
export function createRequestStack(doc, host, timers = {}) {
  const clock = { ...GLOBAL_TIMERS, ...timers };
  /** key -> { name, startedAt, timer, pill, label }; `pill` is set once the request shows. */
  const requests = new Map();
  /** The one interval that updates the seconds; it runs only while a pill shows. */
  let tick;

  const shown = () => [...requests.values()].filter((request) => request.pill !== undefined);

  function refresh() {
    const now = clock.now();
    for (const request of shown()) request.label.textContent = elapsedLabel(request.name, now - request.startedAt);
  }

  function layout() {
    const count = shown().length;
    if (count > 0 && tick === undefined) tick = clock.setInterval(refresh, TICK_MS);
    if (count === 0 && tick !== undefined) {
      clock.clearInterval(tick);
      tick = undefined;
    }
    if (!host) return;
    host.hidden = count === 0;
    const offset = count === 0 ? 0 : (Number(host.offsetHeight) || 0) + STACK_GAP_PX;
    doc.documentElement?.style?.setProperty('--request-stack-offset', `${offset}px`);
  }

  function show(request) {
    request.timer = undefined;
    const spinner = doc.createElement('span');
    spinner.className = 'spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const label = doc.createElement('span');
    label.className = 'request-label';
    label.textContent = elapsedLabel(request.name, clock.now() - request.startedAt);
    const pill = doc.createElement('div');
    pill.className = 'request-pill';
    pill.append(spinner, label);
    request.pill = pill;
    request.label = label;
    host?.append(pill);
    layout();
  }

  /** Starts a request; it shows once it has run 300 ms, counted from `startedAt` (now by default). */
  function startRequest(key, name, startedAt = clock.now()) {
    if (requests.has(key)) return;
    const request = { name: String(name), startedAt, timer: undefined, pill: undefined, label: undefined };
    requests.set(key, request);
    const age = Math.max(0, clock.now() - startedAt);
    if (age >= SLOW_AFTER_MS) show(request);
    else request.timer = clock.setTimeout(() => show(request), SLOW_AFTER_MS - age);
  }

  /** Ends a request, whether it succeeded or failed: its pill goes, and nothing is left of it. */
  function endRequest(key) {
    const request = requests.get(key);
    if (!request) return;
    requests.delete(key);
    if (request.timer !== undefined) clock.clearTimeout(request.timer);
    if (request.pill === undefined) return;
    request.pill.remove();
    layout();
  }

  /** Follows the workspace's `/pendingActions` (`[{ id, name, startedAt }]`): new entries start, gone ones end. */
  function syncPendingActions(list) {
    const keys = new Set();
    for (const entry of Array.isArray(list) ? list : []) {
      if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string') continue;
      if (typeof entry.id !== 'number' && typeof entry.id !== 'string') continue;
      const key = `server:${entry.id}`;
      keys.add(key);
      startRequest(key, entry.name, Number.isFinite(entry.startedAt) ? entry.startedAt : clock.now());
    }
    for (const key of [...requests.keys()]) {
      if (key.startsWith('server:') && !keys.has(key)) endRequest(key);
    }
  }

  return { startRequest, endRequest, syncPendingActions };
}
