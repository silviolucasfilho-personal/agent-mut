// How a page gets back in step with the app, kept free of DOM globals so it can be tested. Every page learns the
// repository name and the id of this start of the app before anything else (`GET /api/state`) and sends the id with
// each action; a server with another id refuses it. web/renderer.js then rebuilds the page from the server, and
// reloads it only when that fails, at most once per start of the app. A panel closed on the page stays closed until
// the server has closed it too.

/** How long a request waits for the server's answer. */
export const ANSWER_LIMIT_MS = 10_000;
/** How long the page waits before it asks a server that did not answer again. */
export const RETRY_MS = 3000;

/** The sessionStorage key of the start id the page was last reloaded for. */
export const RELOADED_KEY = 'agent-mut.reloaded';

/** The surface id of a generated screen is this and the time it was made (`showGenerated` of the server). */
const GENERATED_PREFIX = 'gen_';
/** The surface of the app itself (`APP_SURFACE` of the server), which is never closed. */
const APP_SURFACE = 'app';

/** The answer of the state request, or an error when it is none. */
export function stateOf(body) {
  if (typeof body?.startId !== 'string' || typeof body?.repo !== 'string') throw new Error('not the state of an app');
  return { startId: body.startId, repo: body.repo };
}

/** Asks until the server answers. `unanswered` is called once, and `answered` when an answer follows it. */
export async function waitForState({ requestState, wait, unanswered, answered }) {
  for (let told = false; ; told = true) {
    try {
      const state = await requestState();
      if (told) answered();
      return state;
    } catch {
      if (!told) unanswered();
      await wait();
    }
  }
}

/**
 * The recovery of a page. `identity()` is what the page holds, `requestState` and `requestSnapshot` ask the server and
 * throw when it does not answer, `rebuild(snapshot)` draws the page again from the server's surfaces, `keepDraft`
 * saves the chat draft before a reload, `guard` is the sessionStorage, `unanswered` and `failed` tell the person.
 * `start()` runs one recovery at a time. The page is never reloaded while the server does not answer.
 */
export function createRecovery({ identity, requestState, requestSnapshot, rebuild, keepDraft, reload, guard, wait, unanswered, failed }) {
  let running;

  /** Whether the page may reload for this start of the app; the guard is written first, so that it reloads once. */
  function mayReload(startId) {
    try {
      if (guard.getItem(RELOADED_KEY) === startId) return false;
      guard.setItem(RELOADED_KEY, startId);
      return true;
    } catch {
      // Without a guard a reload could repeat for ever.
      return false;
    }
  }

  async function run() {
    for (let told = false; ; ) {
      let state;
      let snapshot;
      try {
        state = await requestState();
        // Another project: nothing of this page is for it, so the page starts fresh and saves no draft.
        if (state.repo !== identity().repo) return mayReload(state.startId) ? reload() : failed();
        snapshot = await requestSnapshot();
      } catch {
        if (!told) unanswered();
        told = true;
        await wait();
        continue;
      }
      // Restarted between the two requests.
      if (snapshot.startId !== state.startId) continue;
      try {
        rebuild(snapshot);
      } catch (error) {
        console.error('agent-mut: could not rebuild the page', error);
        failed();
        keepDraft();
        if (mayReload(state.startId)) reload();
      }
      return undefined;
    }
  }

  return {
    start() {
      running ??= run().finally(() => {
        running = undefined;
      });
      return running;
    },
  };
}

/**
 * The panels closed on this page that the server has not closed yet, by surface id, kept in the sessionStorage under
 * the repository name. A generated screen is not kept over a restart, so the record of one closed in an earlier start
 * is dropped, as is a record of the app. A close of a spec panel keeps the spec it names, so that it is sent again with
 * it and closes no other window's spec.
 */
export function pendingCloses(storage, repo) {
  const key = `agent-mut.closing:${repo}`;
  /** surface id -> the start id it was closed in, or `{ startId, spec }` for a close that names a spec. */
  let held = {};
  try {
    held = JSON.parse(storage.getItem(key)) ?? {};
  } catch {
    // Blocked or unreadable storage: nothing is pending.
  }
  const save = () => {
    try {
      if (Object.keys(held).length > 0) storage.setItem(key, JSON.stringify(held));
      else storage.removeItem(key);
    } catch {
      // Then the records last as long as the page.
    }
  };
  const ids = (startId) => {
    const gone = Object.keys(held).filter((id) => id === APP_SURFACE || (id.startsWith(GENERATED_PREFIX) && held[id] !== startId));
    for (const id of gone) delete held[id];
    if (gone.length > 0) save();
    return Object.keys(held);
  };
  return {
    ids,
    has: (surfaceId, startId) => ids(startId).includes(surfaceId),
    add(surfaceId, startId, spec) {
      held[surfaceId] = spec === undefined ? startId : { startId, spec };
      save();
    },
    /** The spec that the pending close of `surfaceId` names; undefined without one. */
    spec: (surfaceId) => held[surfaceId]?.spec,
    /** With `spec`, only when the pending close still names it: a later close of another spec stays. */
    remove(surfaceId, spec) {
      if (!Object.hasOwn(held, surfaceId) || (spec !== undefined && held[surfaceId]?.spec !== spec)) return;
      delete held[surfaceId];
      save();
    },
  };
}
