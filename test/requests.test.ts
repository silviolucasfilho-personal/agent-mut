import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SLOW_AFTER_MS, TICK_MS, createRequestStack } from '../web/requests.js';

/** A stand-in for a DOM element, with only what web/requests.js uses. */
class FakeElement {
  tag: string;
  parent: FakeElement | undefined;
  children: FakeElement[] = [];
  className = '';
  textContent = '';
  hidden = false;
  offsetHeight = 0;
  attributes = new Map<string, string>();

  constructor(tag: string) {
    this.tag = tag;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  append(...nodes: FakeElement[]) {
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
  }

  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = undefined;
  }
}

/**
 * Timers and a clock that move only when the test says so. The members are arrow functions, own properties of the
 * instance, so that requests.js can take them as they are.
 */
class FakeClock {
  time = 1_000_000;
  private next = 1;
  timeouts = new Map<number, { at: number; run: () => void }>();
  intervals = new Map<number, { at: number; every: number; run: () => void }>();

  now = (): number => this.time;
  setTimeout = (run: () => void, ms: number): number => {
    const id = this.next++;
    this.timeouts.set(id, { at: this.time + ms, run });
    return id;
  };
  clearTimeout = (id: unknown): void => {
    this.timeouts.delete(id as number);
  };
  setInterval = (run: () => void, ms: number): number => {
    const id = this.next++;
    this.intervals.set(id, { at: this.time + ms, every: ms, run });
    return id;
  };
  clearInterval = (id: unknown): void => {
    this.intervals.delete(id as number);
  };

  /** Moves the clock on by `ms`, running every timer that falls due on the way, in time order. */
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      const due: Array<{ id: number; at: number; interval: boolean }> = [];
      for (const [id, timer] of this.timeouts) if (timer.at <= end) due.push({ id, at: timer.at, interval: false });
      for (const [id, timer] of this.intervals) if (timer.at <= end) due.push({ id, at: timer.at, interval: true });
      due.sort((a, b) => a.at - b.at || a.id - b.id);
      const first = due[0];
      if (!first) break;
      this.time = first.at;
      if (first.interval) {
        const interval = this.intervals.get(first.id)!;
        interval.at += interval.every;
        interval.run();
      } else {
        const timeout = this.timeouts.get(first.id)!;
        this.timeouts.delete(first.id);
        timeout.run();
      }
    }
    this.time = end;
  }
}

/** A page with a hidden #request-stack 40 px high once it shows, the root's style properties and a fake clock. */
function page() {
  const host = new FakeElement('div');
  host.hidden = true;
  host.offsetHeight = 40;
  const properties = new Map<string, string>();
  const doc = {
    createElement: (tag: string) => new FakeElement(tag),
    documentElement: { style: { setProperty: (name: string, value: string) => void properties.set(name, value) } },
  };
  const clock = new FakeClock();
  const stack = createRequestStack(doc, host, clock);
  const labels = () => host.children.map((pill) => pill.children[1]!.textContent);
  return { stack, host, clock, labels, offset: () => properties.get('--request-stack-offset') };
}

test('a fast request never shows a pill and leaves no timer', () => {
  const { stack, host, clock, labels, offset } = page();
  stack.startRequest('post:1', 'spec.create');
  clock.advance(50);
  stack.endRequest('post:1');
  clock.advance(1000);
  assert.equal(host.hidden, true);
  assert.deepEqual(labels(), []);
  assert.equal(clock.timeouts.size, 0);
  assert.equal(clock.intervals.size, 0);
  assert.equal(offset(), undefined, '#generating is not moved');
});

test('a request shows no pill before 300 ms, then one with a spinner, its name and its seconds', () => {
  const { stack, host, clock, labels, offset } = page();
  stack.startRequest('post:1', 'sync.run');
  clock.advance(SLOW_AFTER_MS - 1);
  assert.equal(host.hidden, true);
  assert.deepEqual(labels(), []);
  assert.equal(clock.intervals.size, 0);

  clock.advance(1);
  assert.equal(host.hidden, false);
  assert.deepEqual(labels(), ['sync.run · 0s']);
  const pill = host.children[0]!;
  assert.equal(pill.className, 'request-pill');
  assert.equal(pill.children[0]!.className, 'spinner');
  assert.equal(pill.children[0]!.attributes.get('aria-hidden'), 'true');
  // The height of the stack and the gap, so that #generating sits above it.
  assert.equal(offset(), '48px');

  stack.endRequest('post:1');
  assert.equal(host.hidden, true);
  assert.equal(offset(), '0px');
});

test('the seconds go up once a second on one shared interval, which stops when the stack is empty', () => {
  const { stack, host, clock, labels, offset } = page();
  stack.startRequest('post:1', 'sync.run');
  clock.advance(SLOW_AFTER_MS);
  stack.startRequest('post:2', 'chat.send');
  clock.advance(SLOW_AFTER_MS);
  assert.deepEqual(labels(), ['sync.run · 0s', 'chat.send · 0s']);
  assert.equal(clock.intervals.size, 1);

  clock.advance(TICK_MS);
  assert.deepEqual(labels(), ['sync.run · 1s', 'chat.send · 1s']);
  clock.advance(TICK_MS);
  assert.deepEqual(labels(), ['sync.run · 2s', 'chat.send · 2s']);

  stack.endRequest('post:1');
  assert.deepEqual(labels(), ['chat.send · 2s']);
  assert.equal(clock.intervals.size, 1);
  stack.endRequest('post:2');
  assert.equal(clock.intervals.size, 0);
  assert.equal(host.hidden, true);
  assert.equal(offset(), '0px');

  // A new slow request starts a new interval.
  stack.startRequest('post:3', 'spec.tree');
  clock.advance(SLOW_AFTER_MS);
  assert.equal(clock.intervals.size, 1);
  stack.endRequest('post:3');
  assert.equal(clock.intervals.size, 0);
});

test('syncPendingActions adds the new entries of the workspace, counted from startedAt, and removes the gone ones', () => {
  const { stack, host, clock, labels, offset } = page();
  const start = clock.time;
  stack.syncPendingActions([{ id: 1, name: 'sync.run', startedAt: start }]);
  assert.deepEqual(labels(), []);
  clock.advance(SLOW_AFTER_MS);
  assert.deepEqual(labels(), ['sync.run · 0s']);

  // An entry that has already run a while (the page was opened late) shows at once with its seconds.
  stack.startRequest('post:1', 'chat.send');
  stack.syncPendingActions([
    { id: 1, name: 'sync.run', startedAt: start },
    { id: 2, name: 'langfuse.traces', startedAt: start - 5000 },
  ]);
  assert.deepEqual(labels(), ['sync.run · 0s', 'langfuse.traces · 5s']);

  // The same list again changes nothing; a start in the future (another clock) counts as 0 seconds.
  stack.syncPendingActions([
    { id: 1, name: 'sync.run', startedAt: start },
    { id: 2, name: 'langfuse.traces', startedAt: start - 5000 },
    { id: 3, name: 'spec.tree', startedAt: clock.time + 60_000 },
  ]);
  assert.deepEqual(labels(), ['sync.run · 0s', 'langfuse.traces · 5s']);
  clock.advance(SLOW_AFTER_MS);
  assert.deepEqual(labels(), ['sync.run · 0s', 'langfuse.traces · 5s', 'chat.send · 0s', 'spec.tree · 0s']);

  stack.syncPendingActions([{ id: 2, name: 'langfuse.traces', startedAt: start - 5000 }]);
  assert.deepEqual(labels(), ['langfuse.traces · 5s', 'chat.send · 0s']);

  // The renderer's own post is not the workspace's: an empty list leaves it.
  stack.syncPendingActions([]);
  assert.deepEqual(labels(), ['chat.send · 0s']);
  stack.endRequest('post:1');
  assert.equal(host.hidden, true);
  assert.equal(clock.timeouts.size, 0);
  assert.equal(clock.intervals.size, 0);
  assert.equal(offset(), '0px');

  // Anything but a list of entries is no entry.
  stack.syncPendingActions(undefined);
  stack.syncPendingActions([null, { id: 4 }, { name: 'no id' }]);
  clock.advance(SLOW_AFTER_MS);
  assert.deepEqual(labels(), []);
});

for (const outcome of ['succeeds', 'fails'] as const) {
  test(`a slow request that ${outcome} leaves no pill, no timer and no offset`, async () => {
    const { stack, host, clock, labels, offset } = page();
    let finish!: () => void;
    const work = new Promise<void>((resolve, reject) => (finish = outcome === 'succeeds' ? () => resolve() : () => reject(new Error('offline'))));
    // As the renderer's sendAction does.
    const sent = (async () => {
      stack.startRequest('post:1', 'chat.send');
      try {
        await work;
      } finally {
        stack.endRequest('post:1');
      }
    })();
    clock.advance(SLOW_AFTER_MS + TICK_MS);
    assert.deepEqual(labels(), ['chat.send · 1s']);

    finish();
    if (outcome === 'succeeds') await sent;
    else await assert.rejects(sent, /offline/);
    assert.deepEqual(labels(), []);
    assert.equal(host.hidden, true);
    assert.equal(clock.timeouts.size, 0);
    assert.equal(clock.intervals.size, 0);
    assert.equal(offset(), '0px');
  });
}

test('the stack is a live region above open dialogs, and #generating sits above it', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /<div id="request-stack" role="status" aria-live="polite" hidden><\/div>/);
  const css = readFileSync(new URL('../web/style.css', import.meta.url), 'utf8').replace(/\s+/g, ' ');
  const stackRule = css.match(/#request-stack \{([^}]*)\}/)?.[1] ?? '';
  for (const declaration of ['position: fixed;', 'z-index: 25;', 'pointer-events: none;', 'flex-direction: column-reverse;']) {
    assert.ok(stackRule.includes(declaration), `#request-stack has ${declaration}`);
  }
  assert.match(css, /#generating \{[^}]*bottom: calc\(16px \+ var\(--request-stack-offset, 0px\)\);/);
});
