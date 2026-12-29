// The server-sent event stream of the page (`/api/stream`), shared by the tabs of one browser, kept free of DOM globals
// so it can be tested. A browser opens at most 6 connections per origin over HTTP/1.1, so a stream per tab would use
// them all up with 6 tabs and leave page loads and clicks waiting. Instead the tab that holds the Web Lock
// `agent-mut-state` (the leader) opens the one EventSource and passes every event, and each change of the connection,
// on the BroadcastChannel `agent-mut-state`. The other tabs (followers) open no stream and apply what the leader
// passes on. When the leader goes, the lock goes with it, and a waiting follower takes it and opens the stream. Without
// BroadcastChannel or Web Locks a tab opens its own stream.

/** The Web Lock held by the leader. A page from before the stream of `/api/` held another, and is not followed. */
export const LOCK_NAME = 'agent-mut-state';
/** The BroadcastChannel between the tabs. */
export const CHANNEL_NAME = 'agent-mut-state';

/**
 * Starts the stream of this tab and keeps it until the tab unloads. `deps` holds `EventSource`, `BroadcastChannel`
 * and `locks` (`navigator.locks`; either of the last two may be missing), `target` (the window, for `pagehide`,
 * `beforeunload` and `pageshow`), `url()`, the stream's address now, `onEvent(data)` with the text of each event, in
 * every tab, and `onStatus('open' | 'error', own)` (`own`: the stream is this tab's, not passed on by the leader). An
 * EventSource does not show why a request failed and does not try again after a refusal, so on any error it is closed,
 * and after `wait(attempt)` and `failed()` it is opened again. Returns `{ stop, reopen }`; `pagehide` and
 * `beforeunload` call `stop` too, and a page restored from the back/forward cache starts again. `reopen` opens the
 * stream anew, when this tab holds it.
 */
export function startStream(deps) {
  const { EventSource: Source, BroadcastChannel: Channel, locks, target, url, onEvent, onStatus, failed, wait } = deps;
  /** The state of the running stream: { source, channel, abort, release, leader, stopped }; null once stopped. */
  let session = null;

  /** Posts on the channel, unless the stream has stopped or has no channel. */
  function send(current, message) {
    if (current.stopped || !current.channel) return;
    current.channel.postMessage(message);
  }

  /** Opens the EventSource, and again after each error; a leader also posts what it gets to the followers. */
  function open(current, attempt = 0) {
    if (current.stopped) return;
    let failures = attempt;
    const source = new Source(url());
    current.source = source;
    const status = (value) => {
      if (current.stopped || current.source !== source) return;
      if (current.leader) send(current, { type: 'status', status: value });
      onStatus(value, true);
    };
    source.onopen = () => status('open');
    source.onmessage = (event) => {
      if (current.stopped) return;
      failures = 0;
      if (current.leader) send(current, { type: 'event', data: event.data });
      onEvent(event.data);
    };
    source.onerror = async () => {
      source.close();
      if (current.stopped || current.source !== source) return;
      status('error');
      await wait(failures);
      if (current.stopped || current.source !== source) return;
      await failed();
      if (!current.stopped && current.source === source) open(current, failures + 1);
    };
  }

  /** What the leader posts, which a follower applies. */
  function receive(current, message) {
    if (current.stopped || current.leader || message === null || typeof message !== 'object') return;
    if (message.type === 'event' && typeof message.data === 'string') onEvent(message.data);
    else if (message.type === 'status' && (message.status === 'open' || message.status === 'error')) onStatus(message.status, false);
  }

  function start() {
    if (session) return;
    const current = { source: undefined, channel: undefined, abort: undefined, release: undefined, leader: false, stopped: false };
    session = current;
    if (!Channel || !locks) {
      open(current);
      return;
    }
    current.channel = new Channel(CHANNEL_NAME);
    current.channel.onmessage = (event) => receive(current, event.data);
    // A follower that unloads aborts its request, so that it never becomes the leader of a dead page.
    current.abort = new AbortController();
    locks
      .request(LOCK_NAME, { signal: current.abort.signal }, () => {
        if (current.stopped) return undefined;
        current.leader = true;
        open(current);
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
    if (current.release) current.release();
    else current.abort?.abort();
    current.channel?.close();
  }

  /** Opens the stream at its address of now, without the wait that follows an error; a follower holds none. */
  function reopen() {
    const current = session;
    const old = current?.source;
    if (!old) return;
    // The new one first takes the place, so that the old one is not opened again by its error.
    open(current);
    old.close();
  }

  target.addEventListener('pagehide', stop);
  target.addEventListener('beforeunload', stop);
  target.addEventListener('pageshow', (event) => {
    if (event?.persisted === true) start();
  });
  start();
  return { stop, reopen };
}
