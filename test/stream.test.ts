import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { CHANNEL_NAME, LOCK_NAME, STREAM_URL, startStream } from '../web/stream.js';
import type { ChannelMessage } from '../web/stream.js';

/** Lets the posts on the channel and the lock grants, which run as microtasks, go through. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

const APP = { version: '1.0', createSurface: { surfaceId: 'app', catalogId: 'c', components: [{ id: 'root', component: 'Text', text: 'Board' }], dataModel: { n: 2 } } };
const PANEL = { version: '1.0', createSurface: { surfaceId: 'chat', catalogId: 'c', components: [], dataModel: {} } };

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

    /** The server sends a message; nothing reaches a closed stream. */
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

  /**
   * A tab: its window, what it applied, and its open surfaces for the snapshot. With `api` it holds the state stream
   * too, of the start `state.startId`; its waits end when the test calls `resume`.
   */
  function tab(options: { channel?: boolean; locks?: boolean; surfaces?: unknown[]; api?: boolean } = {}) {
    const target = new EventTarget();
    const events: string[] = [];
    const state = { startId: 'one', failed: 0, attempts: [] as number[] };
    const waits: Array<() => void> = [];
    const resume = async () => {
      for (const done of waits.splice(0)) done();
      await settle();
    };
    const api = {
      url: () => `/api/stream?startId=${state.startId}`,
      onEvent: (data: string) => void events.push(data),
      failed: async () => void state.failed++,
      wait: (attempt: number) => {
        state.attempts.push(attempt);
        return new Promise<void>((resolve) => waits.push(resolve));
      },
    };
    const messages: string[] = [];
    const statuses: string[] = [];
    const owns: boolean[] = [];
    const stream = startStream({
      EventSource: FakeEventSource,
      BroadcastChannel: options.channel === false ? undefined : FakeChannel,
      locks: options.locks === false ? undefined : locks,
      target,
      onMessage: (data) => void messages.push(data),
      onStatus: (status, own) => {
        statuses.push(status);
        owns.push(own);
      },
      getSnapshot: () => options.surfaces ?? [],
      ...(options.api ? { api } : {}),
    });
    const fire = (type: string, persisted?: boolean) => {
      const event = new Event(type);
      if (persisted !== undefined) Object.defineProperty(event, 'persisted', { value: persisted });
      target.dispatchEvent(event);
    };
    return { messages, statuses, owns, stream, fire, events, state, resume };
  }

  const ofType = (type: ChannelMessage['type']) => posts.filter((post) => post.type === type);
  /** The state streams that were opened, oldest first. */
  const apiSources = () => sources.filter((source) => source.url.startsWith('/api/'));
  return { sources, channels, posts, requested, tab, ofType, apiSources };
}

test('only the leader opens the state stream, and it passes each event to the followers', async () => {
  const page = browser();
  const leader = page.tab({ api: true });
  await settle();
  const follower = page.tab({ api: true });
  await settle();
  assert.deepEqual(page.apiSources().map((source) => source.url), ['/api/stream?startId=one']);

  page.apiSources()[0]!.emit('{"areas":["board"]}');
  await settle();
  assert.deepEqual(leader.events, ['{"areas":["board"]}']);
  assert.deepEqual(follower.events, ['{"areas":["board"]}']);
  assert.deepEqual([leader.messages, follower.messages], [[], []], 'an event is no A2UI message');
});

test('after an error the state stream is closed and, after a wait, opened again at its address of then', async () => {
  const page = browser();
  const tab = page.tab({ api: true });
  await settle();
  const first = page.apiSources()[0]!;
  first.fail();
  assert.equal(first.closed, true);
  assert.equal(page.apiSources().length, 1, 'it waits first');

  tab.state.startId = 'two';
  await tab.resume();
  assert.equal(tab.state.failed, 1);
  assert.equal(page.apiSources()[1]!.url, '/api/stream?startId=two');

  // The wait grows while it fails, and starts again after an event.
  page.apiSources()[1]!.fail();
  await tab.resume();
  page.apiSources()[2]!.emit('{}');
  page.apiSources()[2]!.fail();
  await tab.resume();
  assert.deepEqual(tab.state.attempts, [0, 1, 0]);
  assert.equal(page.apiSources().length, 4);
});

test('stop closes the state stream, also while it waits to be opened again', async () => {
  const page = browser();
  const tab = page.tab({ api: true });
  await settle();
  tab.stream.stop();
  assert.equal(page.apiSources()[0]!.closed, true);

  const waiting = page.tab({ api: true });
  await settle();
  page.apiSources()[1]!.fail();
  waiting.stream.stop();
  await waiting.resume();
  assert.equal(page.apiSources().length, 2);
});

test('reopenApi opens the state stream at once, at its address of then; a follower opens none', async () => {
  const page = browser();
  const leader = page.tab({ api: true });
  await settle();
  const follower = page.tab({ api: true });
  await settle();
  leader.state.startId = 'two';
  follower.stream.reopenApi();
  assert.equal(page.apiSources().length, 1);
  leader.stream.reopenApi();
  assert.deepEqual(page.apiSources().map((source) => [source.url, source.closed]), [
    ['/api/stream?startId=one', true],
    ['/api/stream?startId=two', false],
  ]);

  // While it waits after an error: the wait then opens no second one.
  page.apiSources()[1]!.fail();
  leader.stream.reopenApi();
  await leader.resume();
  assert.equal(page.apiSources().length, 3);
});

test('a new leader opens the state stream and passes its events on', async () => {
  const page = browser();
  const first = page.tab({ api: true });
  await settle();
  const second = page.tab({ api: true });
  const third = page.tab({ api: true });
  await settle();
  first.fire('pagehide');
  await settle();
  assert.equal(page.apiSources().length, 2);
  assert.equal(page.apiSources()[0]!.closed, true);

  page.apiSources()[1]!.emit('{"specs":["s1"]}');
  await settle();
  assert.deepEqual([first.events, second.events, third.events], [[], ['{"specs":["s1"]}'], ['{"specs":["s1"]}']]);
});

for (const missing of ['BroadcastChannel', 'navigator.locks'] as const) {
  test(`without ${missing} a tab opens its own EventSource, as before`, async () => {
    const page = browser();
    const options = missing === 'BroadcastChannel' ? { channel: false } : { locks: false };
    const tab = page.tab(options);
    await settle();
    assert.equal(page.sources.length, 1);
    assert.equal(page.sources[0]!.url, STREAM_URL);
    assert.deepEqual(page.requested, [], 'no lock is requested');
    assert.equal(page.channels.size, 0, 'no channel is opened');

    page.sources[0]!.open();
    page.sources[0]!.emit('{"a":1}');
    page.sources[0]!.fail();
    assert.deepEqual(tab.messages, ['{"a":1}']);
    assert.deepEqual(tab.statuses, ['open', 'error']);
    assert.deepEqual(page.posts, []);

    // A second tab in the same browser opens its own stream too.
    page.tab(options);
    await settle();
    assert.equal(page.sources.length, 2);
  });
}

test('a single tab becomes leader: it takes the lock, opens one EventSource, handles and broadcasts each message', async () => {
  const page = browser();
  const tab = page.tab();
  await settle();
  assert.deepEqual(page.requested, [LOCK_NAME]);
  assert.equal(LOCK_NAME, 'agent-mut-stream');
  assert.equal(CHANNEL_NAME, 'agent-mut-stream');
  assert.equal(page.sources.length, 1);
  assert.equal(page.sources[0]!.url, '/a2ui/stream');
  assert.deepEqual(page.posts, [{ type: 'hello' }], 'it said hello while it waited for the lock');

  page.sources[0]!.open();
  page.sources[0]!.emit('{"a":1}');
  page.sources[0]!.fail();
  assert.deepEqual(tab.messages, ['{"a":1}']);
  assert.deepEqual(tab.statuses, ['open', 'error']);
  assert.deepEqual(page.posts.slice(1), [
    { type: 'status', status: 'open' },
    { type: 'message', data: '{"a":1}' },
    { type: 'status', status: 'error' },
  ]);
});

test('a follower opens no EventSource, applies the first snapshot only, then the live messages and status', async () => {
  const page = browser();
  const leader = page.tab({ surfaces: [APP, PANEL] });
  await settle();
  const follower = page.tab();
  await settle();
  assert.equal(page.sources.length, 1, 'only the leader streams');
  assert.deepEqual(page.ofType('snapshot'), [{ type: 'snapshot', messages: [APP, PANEL] }]);
  assert.deepEqual(follower.messages, [JSON.stringify(APP), JSON.stringify(PANEL)], 'the open surfaces show at once');
  assert.deepEqual(leader.messages, [], 'the leader applies no hello and no snapshot');

  page.sources[0]!.emit('{"b":2}');
  page.sources[0]!.open();
  page.sources[0]!.fail();
  await settle();
  assert.deepEqual(follower.messages.slice(2), ['{"b":2}']);
  assert.deepEqual(follower.statuses, ['open', 'error']);
  assert.deepEqual(leader.messages, ['{"b":2}']);

  // A third tab gets its own snapshot; the follower, already in step, does not apply it again.
  const third = page.tab();
  await settle();
  assert.equal(page.sources.length, 1);
  assert.equal(page.ofType('snapshot').length, 2);
  assert.deepEqual(third.messages, [JSON.stringify(APP), JSON.stringify(PANEL)]);
  assert.deepEqual(follower.messages, [JSON.stringify(APP), JSON.stringify(PANEL), '{"b":2}']);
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
  assert.deepEqual(leader.messages, ['{"c":3}']);

  // Its lock request was aborted: when the leader goes too, no dead page opens a stream.
  leader.fire('pagehide');
  await settle();
  assert.equal(page.sources.length, 1);
  assert.equal(page.sources[0]!.closed, true);
});

test('when the leader closes, the next waiting tab becomes leader with exactly one new EventSource', async () => {
  const page = browser();
  const first = page.tab({ surfaces: [APP] });
  await settle();
  const second = page.tab({ surfaces: [APP] });
  const third = page.tab({ surfaces: [APP] });
  await settle();
  assert.equal(page.sources.length, 1);

  first.fire('pagehide');
  first.fire('beforeunload');
  await settle();
  assert.equal(page.sources.length, 2, 'one new stream');
  assert.equal(page.sources[0]!.closed, true);
  assert.equal(page.sources[1]!.closed, false);

  // The new leader (the first in line) streams and passes the messages on; the closed tab gets nothing.
  page.sources[1]!.emit('{"d":4}');
  await settle();
  assert.deepEqual(second.messages.slice(-1), ['{"d":4}']);
  assert.deepEqual(third.messages.slice(-1), ['{"d":4}']);
  assert.ok(!first.messages.includes('{"d":4}'));

  // It answers the hello of a new tab.
  const fourth = page.tab();
  await settle();
  assert.equal(page.sources.length, 2);
  assert.deepEqual(fourth.messages, [JSON.stringify(APP)]);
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
  assert.deepEqual(leader.messages, ['{"e":5}']);

  // A restored follower says hello again and applies the new snapshot.
  const follower = page.tab();
  await settle();
  follower.fire('pagehide');
  follower.fire('pageshow', true);
  await settle();
  assert.equal(page.sources.length, 2);
  assert.equal(page.ofType('snapshot').length, 2);
  page.sources[1]!.emit('{"f":6}');
  await settle();
  assert.deepEqual(follower.messages, ['{"f":6}']);

  // A restored tab without BroadcastChannel opens its own stream again.
  const direct = page.tab({ channel: false });
  direct.fire('pagehide');
  direct.fire('pageshow', true);
  assert.equal(page.sources.length, 4);
  assert.equal(page.sources[2]!.closed, true);
  assert.equal(page.sources[3]!.closed, false);
});

test('a status change says whether the stream is the tab\'s own or passed on by the leader', async () => {
  const page = browser();
  const leader = page.tab();
  await settle();
  const follower = page.tab();
  await settle();
  page.sources[0]!.fail();
  await settle();
  assert.deepEqual([leader.owns, follower.owns], [[true], [false]]);
});

test('the renderer starts the shared stream, opens no EventSource itself, and replaces a surface it gets again', async () => {
  const renderer = await readFile(new URL('../web/renderer.js', import.meta.url), 'utf8');
  assert.match(renderer, /import \{ startStream \} from '\.\/stream\.js'/);
  assert.doesNotMatch(renderer, /new EventSource\(/);
  assert.ok(renderer.includes('startStream({'));
  assert.ok(renderer.includes('getSnapshot,'));
  // The surface is deleted before anything is drawn; only comments and what it carries over (tabs, typed text) come first.
  assert.match(
    renderer,
    /function createSurface\([^\n]*\) \{\n(\s*\/\/[^\n]*\n|\s*const open = surfaces\.get\(surfaceId\);\n|\s*if \(open\) carry \?\?= carryOf\(open\);\n)*\s*deleteSurface\(surfaceId\);/,
    'createSurface replaces an open surface',
  );
  assert.ok(
    renderer.includes('createSurface: { surfaceId: surface.id, catalogId: surface.catalogId, components: [...surface.components.values()], dataModel: surface.data }'),
    'the snapshot has one createSurface per surface, from its current state',
  );
});
