// The server-sent event stream of the renderer, shared by the tabs of one browser, kept free of DOM globals so it
// can be tested. A browser opens at most 6 connections per origin over HTTP/1.1, so a stream per tab would use them
// all up with 6 tabs and leave page loads and clicks waiting. Instead the tab that holds the Web Lock
// `agent-mut-stream` (the leader) opens the one EventSource and passes every message, and each change of the
// connection, on the BroadcastChannel `agent-mut-stream`. The other tabs (followers) open no stream: they say
// `hello` and apply the leader's `snapshot`, then its messages. When the leader goes, the lock goes with it, and a
// waiting follower takes it and opens the stream. Without BroadcastChannel or Web Locks a tab opens its own stream.

/** The stream of A2UI messages of the server. */
export const STREAM_URL = '/a2ui/stream';
/** The Web Lock held by the leader. */
export const LOCK_NAME = 'agent-mut-stream';
/** The BroadcastChannel between the tabs. */
export const CHANNEL_NAME = 'agent-mut-stream';

/**
 * Starts the stream of this tab and keeps it until the tab unloads. `deps` holds `EventSource`, `BroadcastChannel`
 * and `locks` (`navigator.locks`; either of the last two may be missing), `target` (the window, for `pagehide`,
 * `beforeunload` and `pageshow`), `onMessage(data)` with the text of each message, `onStatus('open' | 'error', own)`
 * (`own`: the stream is this tab's, not passed on by the leader) and `getSnapshot()`, the messages that rebuild the
 * surfaces of this tab. Returns `{ stop, reopenApi }`; `pagehide` and `beforeunload` call `stop` too, and a page
 * restored from the back/forward cache starts again. `reopenApi` opens the state stream anew, when this tab holds it.
 *
 * With `api` the state stream of the JSON API (`/api/stream`) is held beside it by the same tab, so that the tabs of a
 * browser still share their connections: `api.url()` is its address now, `api.onEvent(data)` gets the text of each
 * event, in every tab. An EventSource does not show why a request failed and does not try again after a refusal, so on
 * any error it is closed, and after `api.wait(attempt)` and `api.failed()` it is opened again.
 */
export function startStream(deps) {
  const { EventSource: Source, BroadcastChannel: Channel, locks, target, onMessage, onStatus, getSnapshot, api } = deps;
  /** The state of the running stream: { source, channel, abort, release, leader, synced, stopped }; null once stopped. */
  let session = null;

  /** Posts on the channel, unless the stream has stopped or has no channel. */
  function send(current, message) {
    if (current.stopped || !current.channel) return;
    current.channel.postMessage(message);
  }

  /** Opens the EventSource; a leader also posts what it gets to the followers. */
  function open(current, leader) {
    const source = new Source(STREAM_URL);
    const status = (value) => {
      if (current.stopped) return;
      if (leader) send(current, { type: 'status', status: value });
      onStatus(value, true);
    };
    source.onopen = () => status('open');
    source.onerror = () => status('error');
    source.onmessage = (event) => {
      if (current.stopped) return;
      if (leader) send(current, { type: 'message', data: event.data });
      onMessage(event.data);
    };
    return source;
  }

  /** Opens the state stream of the JSON API, and again after each error. */
  function openApi(current, leader, attempt = 0) {
    if (!api || current.stopped) return;
    let failures = attempt;
    const source = new Source(api.url());
    current.api = source;
    source.onmessage = (event) => {
      if (current.stopped) return;
      failures = 0;
      if (leader) send(current, { type: 'api', data: event.data });
      api.onEvent(event.data);
    };
    source.onerror = async () => {
      source.close();
      if (current.stopped || current.api !== source) return;
      await api.wait(failures);
      if (current.stopped || current.api !== source) return;
      await api.failed();
      if (!current.stopped && current.api === source) openApi(current, leader, failures + 1);
    };
  }

  /** What the other tabs post: the leader answers `hello`; a follower applies the rest. */
  function receive(current, message) {
    if (current.stopped || message === null || typeof message !== 'object') return;
    if (current.leader) {
      if (message.type === 'hello') send(current, { type: 'snapshot', messages: getSnapshot() });
      return;
    }
    if (message.type === 'message' && typeof message.data === 'string') onMessage(message.data);
    else if (message.type === 'api' && typeof message.data === 'string') api?.onEvent(message.data);
    else if (message.type === 'status' && (message.status === 'open' || message.status === 'error')) onStatus(message.status, false);
    else if (message.type === 'snapshot' && !current.synced && Array.isArray(message.messages)) {
      // Only the first snapshot: the later ones answer other new tabs, and this one is already in step.
      current.synced = true;
      for (const entry of message.messages) onMessage(JSON.stringify(entry));
    }
  }

  function start() {
    if (session) return;
    const current = { source: undefined, api: undefined, channel: undefined, abort: undefined, release: undefined, leader: false, synced: false, stopped: false };
    session = current;
    if (!Channel || !locks) {
      current.source = open(current, false);
      openApi(current, false);
      return;
    }
    current.channel = new Channel(CHANNEL_NAME);
    current.channel.onmessage = (event) => receive(current, event.data);
    send(current, { type: 'hello' });
    // A follower that unloads aborts its request, so that it never becomes the leader of a dead page.
    current.abort = new AbortController();
    locks
      .request(LOCK_NAME, { signal: current.abort.signal }, () => {
        if (current.stopped) return undefined;
        current.leader = true;
        current.source = open(current, true);
        openApi(current, true);
        // The lock is held until this promise is resolved, by stop().
        return new Promise((resolve) => {
          current.release = resolve;
        });
      })
      .catch(() => {
        // An aborted request: the tab has stopped.
      });
  }

  /** Closes the stream, gives back the lock (or gives up waiting for it) and closes the channel. Safe to call twice. */
  function stop() {
    const current = session;
    if (!current) return;
    session = null;
    current.stopped = true;
    current.source?.close();
    current.api?.close();
    if (current.release) current.release();
    else current.abort?.abort();
    current.channel?.close();
  }

  /** Opens the state stream at its address of now, without the wait that follows an error; a follower holds none. */
  function reopenApi() {
    const current = session;
    const old = current?.api;
    if (!old) return;
    // The new one first takes the place, so that the old one is not opened again by its error.
    openApi(current, current.leader);
    old.close();
  }

  target.addEventListener('pagehide', stop);
  target.addEventListener('beforeunload', stop);
  target.addEventListener('pageshow', (event) => {
    if (event?.persisted === true) start();
  });
  start();
  return { stop, reopenApi };
}
