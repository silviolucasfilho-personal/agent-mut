import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { CHANNEL_NAME, LOCK_NAME, startStream } from '../web/stream.js';
import type { ChannelMessage } from '../web/stream.js';

/** Lets the posts on the channel and the lock grants, which run as microtasks, go through. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * A browser with what web/stream.js uses: the EventSources its tabs open, a BroadcastChannel bus that delivers to
 * the other open channels of the same name, and a lock manager that grants the lock to one request at a time, in the
 * order they came, and drops a pending request whose signal is aborted.
 */
function browser() {
  const sources: FakeEventSource[] = [];
  const channels = new Set<FakeChannel>();
  const posts: ChannelMessage[] = [];
  const requested: string[] = [];

  class FakeEventSource {
    url: string;
    closed = false;
    onopen: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;

    constructor(url: string) {
      this.url = url;
      sources.push(this);
    }

    close() {
      this.closed = true;
    }

    /** The server sends an event; nothing reaches a closed stream. */
    emit(data: string) {
      if (!this.closed) this.onmessage?.({ data });
    }

    open() {
      if (!this.closed) this.onopen?.({});
    }

    fail() {
      if (!this.closed) this.onerror?.({});
    }
  }

  class FakeChannel {
    name: string;
    closed = false;
    onmessage: ((event: { data: unknown }) => void) | null = null;

    constructor(name: string) {
      this.name = name;
      channels.add(this);
    }

    postMessage(message: ChannelMessage) {
      if (this.closed) throw new Error('InvalidStateError: the channel is closed');
      posts.push(message);
      for (const other of channels) {
        if (other === this || other.name !== this.name) continue;
        const data = structuredClone(message);
        queueMicrotask(() => {
          if (!other.closed) other.onmessage?.({ data });
        });
      }
    }

    close() {
      this.closed = true;
      channels.delete(this);
    }
  }

  type Request = { callback: (lock: unknown) => unknown; resolve: (value: unknown) => void; reject: (error: unknown) => void };
  const queue: Request[] = [];
  let holder: Request | undefined;
  function grant() {
    if (holder || queue.length === 0) return;
    const request = queue.shift()!;
    holder = request;
    Promise.resolve()
      .then(() => request.callback({ name: LOCK_NAME, mode: 'exclusive' }))
      .then(
        (value) => {
          holder = undefined;
          request.resolve(value);
          grant();
        },
        (error) => {
          holder = undefined;
          request.reject(error);
          grant();
        },
      );
  }
  const locks = {
    request(name: string, options: { signal?: AbortSignal }, callback: (lock: unknown) => unknown): Promise<unknown> {
      requested.push(name);
      return new Promise((resolve, reject) => {
        const request = { callback, resolve, reject };
        options.signal?.addEventListener('abort', () => {
          const index = queue.indexOf(request);
          if (index < 0) return;
          queue.splice(index, 1);
          reject(new Error('AbortError'));
        });
        queue.push(request);
        grant();
      });
    },
  };

  /** A tab: its window and what it applied, of the start `state.startId`; its waits end when the test calls `resume`. */
  function tab(options: { channel?: boolean; locks?: boolean } = {}) {
    const target = new EventTarget();
    const events: string[] = [];
    const statuses: string[] = [];
    const owns: boolean[] = [];
    const state = { startId: 'one', failed: 0, attempts: [] as number[] };
    const waits: Array<() => void> = [];
    const resume = async () => {
      for (const done of waits.splice(0)) done();
      await settle();
    };
    const stream = startStream({
      EventSource: FakeEventSource,
      BroadcastChannel: options.channel === false ? undefined : FakeChannel,
      locks: options.locks === false ? undefined : locks,
      target,
      url: () => `/api/stream?startId=${state.startId}`,
      onEvent: (data) => void events.push(data),
      onStatus: (status, own) => {
        statuses.push(status);
        owns.push(own);
      },
      failed: async () => void state.failed++,
      wait: (attempt) => {
        state.attempts.push(attempt);
        return new Promise<void>((resolve) => waits.push(resolve));
      },
    });
    const fire = (type: string, persisted?: boolean) => {
      const event = new Event(type);
      if (persisted !== undefined) Object.defineProperty(event, 'persisted', { value: persisted });
      target.dispatchEvent(event);
    };
    return { events, statuses, owns, stream, fire, state, resume };
  }

  return { sources, channels, posts, requested, tab };
}

test('only the leader opens the stream, and it passes each event to the followers', async () => {
  const page = browser();
  const leader = page.tab();
  await settle();
  const follower = page.tab();
  await settle();
  assert.deepEqual(page.sources.map((source) => source.url), ['/api/stream?startId=one']);

  page.sources[0]!.emit('{"areas":["board"]}');
  await settle();
  assert.deepEqual(leader.events, ['{"areas":["board"]}']);
  assert.deepEqual(follower.events, ['{"areas":["board"]}']);
});

test('after an error the stream is closed and, after a wait, opened again at its address of then', async () => {
  const page = browser();
  const tab = page.tab();
  await settle();
  const first = page.sources[0]!;
  first.fail();
  assert.equal(first.closed, true);
  assert.deepEqual(tab.statuses, ['error']);
  assert.equal(page.sources.length, 1, 'it waits first');

  tab.state.startId = 'two';
  await tab.resume();
  assert.equal(tab.state.failed, 1);
  assert.equal(page.sources[1]!.url, '/api/stream?startId=two');

  // The wait grows while it fails, and starts again after an event.
  page.sources[1]!.fail();
  await tab.resume();
  page.sources[2]!.emit('{}');
  page.sources[2]!.fail();
  await tab.resume();
  assert.deepEqual(tab.state.attempts, [0, 1, 0]);
  assert.equal(page.sources.length, 4);
});

test('stop closes the stream, also while it waits to be opened again', async () => {
  const page = browser();
  const tab = page.tab();
  await settle();
  tab.stream.stop();
  assert.equal(page.sources[0]!.closed, true);

  const waiting = page.tab();
  await settle();
  page.sources[1]!.fail();
  waiting.stream.stop();
  await waiting.resume();
  assert.equal(page.sources.length, 2);
});

test('reopen opens the stream at once, at its address of then; a follower opens none', async () => {
  const page = browser();
  const leader = page.tab();
  await settle();
  const follower = page.tab();
  await settle();
  leader.state.startId = 'two';
  follower.stream.reopen();
  assert.equal(page.sources.length, 1);
  leader.stream.reopen();
  assert.deepEqual(page.sources.map((source) => [source.url, source.closed]), [
    ['/api/stream?startId=one', true],
    ['/api/stream?startId=two', false],
  ]);

  // While it waits after an error: the wait then opens no second one.
  page.sources[1]!.fail();
  leader.stream.reopen();
  await leader.resume();
  assert.equal(page.sources.length, 3);
});

for (const missing of ['BroadcastChannel', 'navigator.locks'] as const) {
  test(`without ${missing} a tab opens its own EventSource`, async () => {
    const page = browser();
    const options = missing === 'BroadcastChannel' ? { channel: false } : { locks: false };
    const tab = page.tab(options);
    await settle();
    assert.equal(page.sources.length, 1);
    assert.equal(page.sources[0]!.url, '/api/stream?startId=one');
    assert.deepEqual(page.requested, [], 'no lock is requested');
    assert.equal(page.channels.size, 0, 'no channel is opened');

    page.sources[0]!.open();
    page.sources[0]!.emit('{"a":1}');
    page.sources[0]!.fail();
    assert.deepEqual(tab.events, ['{"a":1}']);
    assert.deepEqual(tab.statuses, ['open', 'error']);
    assert.deepEqual(page.posts, []);

    // A second tab in the same browser opens its own stream too.
    page.tab(options);
    await settle();
    assert.equal(page.sources.length, 2);
  });
}

test('a single tab becomes leader: it takes the lock, opens one EventSource, handles and broadcasts each event', async () => {
  const page = browser();
  const tab = page.tab();
  await settle();
  assert.deepEqual(page.requested, [LOCK_NAME]);
  assert.equal(LOCK_NAME, 'agent-mut-state');
  assert.equal(CHANNEL_NAME, 'agent-mut-state');
  assert.equal(page.sources.length, 1);

  page.sources[0]!.open();
  page.sources[0]!.emit('{"a":1}');
  page.sources[0]!.fail();
  assert.deepEqual(tab.events, ['{"a":1}']);
  assert.deepEqual(tab.statuses, ['open', 'error']);
  assert.deepEqual(page.posts, [
    { type: 'status', status: 'open' },
    { type: 'event', data: '{"a":1}' },
    { type: 'status', status: 'error' },
  ]);
});

for (const type of ['pagehide', 'beforeunload'] as const) {
  test(`${type} closes the EventSource, gives back the lock and closes the channel`, async () => {
    const page = browser();
    const tab = page.tab();
    await settle();
    tab.fire(type);
    assert.equal(page.sources[0]!.closed, true);
    assert.equal(page.channels.size, 0);
    // Both events fire on an unload, and stop() may be called again: nothing throws or opens.
    tab.fire('pagehide');
    tab.fire('beforeunload');
    tab.stream.stop();
    await settle();
    assert.equal(page.sources.length, 1);

    // The lock is free again: a new tab becomes leader.
    page.tab();
    await settle();
    assert.equal(page.sources.length, 2);
    assert.equal(page.sources[1]!.closed, false);
  });

  test(`${type} closes the EventSource of a tab without BroadcastChannel`, async () => {
    const page = browser();
    const tab = page.tab({ channel: false });
    tab.fire(type);
    assert.equal(page.sources[0]!.closed, true);
  });
}

test('a follower that unloads leaves the leader connected and never becomes leader later', async () => {
  const page = browser();
  const leader = page.tab();
  await settle();
  const follower = page.tab();
  await settle();
  follower.fire('pagehide');
  await settle();
  assert.equal(page.sources.length, 1);
  assert.equal(page.sources[0]!.closed, false);
  page.sources[0]!.emit('{"c":3}');
  assert.deepEqual(leader.events, ['{"c":3}']);

  // Its lock request was aborted: when the leader goes too, no dead page opens a stream.
  leader.fire('pagehide');
  await settle();
  assert.equal(page.sources.length, 1);
  assert.equal(page.sources[0]!.closed, true);
});

test('when the leader closes, the next waiting tab becomes leader with exactly one new EventSource', async () => {
  const page = browser();
  const first = page.tab();
  await settle();
  const second = page.tab();
  const third = page.tab();
  await settle();
  assert.equal(page.sources.length, 1);

  first.fire('pagehide');
  first.fire('beforeunload');
  await settle();
  assert.equal(page.sources.length, 2, 'one new stream');
  assert.equal(page.sources[0]!.closed, true);
  assert.equal(page.sources[1]!.closed, false);

  // The new leader (the first in line) streams and passes the events on; the closed tab gets nothing.
  page.sources[1]!.emit('{"d":4}');
  await settle();
  assert.deepEqual([first.events, second.events, third.events], [[], ['{"d":4}'], ['{"d":4}']]);
});

test('a page restored from the back/forward cache starts its stream again; a plain pageshow does nothing', async () => {
  const page = browser();
  const leader = page.tab();
  await settle();
  leader.fire('pagehide');
  await settle();
  leader.fire('pageshow', false);
  await settle();
  assert.equal(page.sources.length, 1);

  leader.fire('pageshow', true);
  leader.fire('pageshow', true);
  await settle();
  assert.equal(page.sources.length, 2, 'leader again, with one stream');
  page.sources[1]!.emit('{"e":5}');
  assert.deepEqual(leader.events, ['{"e":5}']);

  // A restored follower gets what the leader passes on again.
  const follower = page.tab();
  await settle();
  follower.fire('pagehide');
  follower.fire('pageshow', true);
  await settle();
  assert.equal(page.sources.length, 2);
  page.sources[1]!.emit('{"f":6}');
  await settle();
  assert.deepEqual(follower.events, ['{"f":6}']);

  // A restored tab without BroadcastChannel opens its own stream again.
  const direct = page.tab({ channel: false });
  direct.fire('pagehide');
  direct.fire('pageshow', true);
  assert.equal(page.sources.length, 4);
  assert.equal(page.sources[2]!.closed, true);
  assert.equal(page.sources[3]!.closed, false);
});

test('a status change reaches every tab and says whether the stream is the tab\'s own or passed on by the leader', async () => {
  const page = browser();
  const leader = page.tab();
  await settle();
  const follower = page.tab();
  await settle();
  page.sources[0]!.open();
  page.sources[0]!.fail();
  await settle();
  assert.deepEqual([leader.statuses, follower.statuses], [['open', 'error'], ['open', 'error']]);
  assert.deepEqual([leader.owns, follower.owns], [[true, true], [false, false]]);
});

test('the renderer starts the shared stream, opens no EventSource itself, and replaces the app it draws again', async () => {
  const renderer = await readFile(new URL('../web/renderer.js', import.meta.url), 'utf8');
  assert.match(renderer, /import \{ startStream \} from '\.\/stream\.js'/);
  assert.doesNotMatch(renderer, /new EventSource\(/);
  assert.ok(renderer.includes('startStream({'));
  // The app on the page is removed before anything is drawn; only comments come first.
  assert.match(renderer, /function drawApp\([^\n]*\) \{\n(\s*\/\/[^\n]*\n)*\s*removeApp\(\);/, 'drawApp replaces the app on the page');
});
