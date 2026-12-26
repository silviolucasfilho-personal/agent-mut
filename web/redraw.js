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

const segmentsOf = (pointer) =>
  pointer === '' || pointer === '/' ? [] : pointer.slice(1).split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** A path as written in a component, seen from the data scope of a list row: one without a leading slash is relative. */
export const absolutePointer = (pointer, scope) => (pointer.startsWith('/') ? pointer : `${scope}/${pointer}`);

export function getPointer(data, pointer) {
  let node = data;
  for (const segment of segmentsOf(pointer)) {
    if (node === null || typeof node !== 'object' || UNSAFE_KEYS.has(segment) || !Object.hasOwn(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

export function setPointer(data, pointer, value) {
  const segments = segmentsOf(pointer);
  if (segments.length === 0) return value;
  if (segments.some((s) => UNSAFE_KEYS.has(s))) return data;
  const root = data !== null && typeof data === 'object' ? data : {};
  let node = root;
  for (const segment of segments.slice(0, -1)) {
    if (node[segment] === null || typeof node[segment] !== 'object') node[segment] = {};
    node = node[segment];
  }
  const last = segments[segments.length - 1];
  if (value === null) {
    if (Array.isArray(node)) node.splice(Number(last), 1);
    else delete node[last];
  } else {
    node[last] = value;
  }
  return root;
}

/**
 * Applies an `updateComponents` or `updateDataModel` message to a surface (`components`: Map by id, `data`).
 * Answers whether anything changed: a component or a value the surface already has changes nothing.
 */
export function applyUpdate(surface, message) {
  let changed = false;
  if (message.updateComponents) {
    for (const component of message.updateComponents.components ?? []) {
      if (deepEqual(surface.components.get(component.id), component)) continue;
      surface.components.set(component.id, component);
      changed = true;
    }
    return changed;
  }
  const update = message.updateDataModel;
  if (!update) return false;
  const path = update.path ?? '/';
  const held = getPointer(surface.data, path);
  // A null value deletes; deleting what is not there changes nothing.
  if (update.value === null ? held === undefined : deepEqual(held, update.value)) return false;
  surface.data = setPointer(surface.data, path, path === '/spec' ? keepTyped(held, update.value) : update.value);
  return true;
}

/**
 * The Spec panel after "Take theirs" (`taken` moved): a title or text typed since the panel loaded stays, with what it
 * loaded, so that Save is told that it is older than the stored text. An untouched editor gets the new text.
 */
function keepTyped(held, next) {
  if (!held?.loaded || !next || held.id !== next.id || held.taken === next.taken) return next;
  const lf = (text) => String(text).replace(/\r\n/g, '\n');
  const typed = lf(held.title) !== lf(held.loaded.title) || lf(held.body) !== lf(held.loaded.body);
  return typed ? { ...next, title: held.title, body: held.body, loaded: held.loaded } : next;
}

/**
 * What `build()` made last time for `key`, as long as `stamp` is the same; else builds, keeps and answers the new
 * one. For a node that is costly to draw (a graph, a diagram): a redraw puts the same node back.
 */
export function keep(ui, key, stamp, build) {
  const kept = ui.get(key);
  if (kept?.stamp === stamp) return kept.node;
  const node = build();
  ui.set(key, { stamp, node });
  return node;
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
