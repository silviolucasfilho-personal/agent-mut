import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { SLOW_AFTER_MS, TICK_MS, createRequestTracker, formatRequestLabel } from '../web/requests.js';

/** A stand-in for a DOM element, with only what web/requests.js uses. */
class FakeElement {
  tag: string;
  parent: FakeElement | undefined;
  children: FakeElement[] = [];
  attributes = new Map<string, string>();
  properties = new Map<string, string>();
  style = { setProperty: (name: string, value: string) => void this.properties.set(name, value) };
  className = '';
  textContent = '';
  hidden = false;

  constructor(tag: string) {
    this.tag = tag;
  }

  /** Each child is 30px high, with the 8px gap of the stack between two of them. */
  get offsetHeight() {
    return this.children.length === 0 ? 0 : this.children.length * 30 + (this.children.length - 1) * 8;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  append(...nodes: FakeElement[]) {
    for (const node of nodes) {
      node.remove();
      node.parent = this;
    }
    this.children.push(...nodes);
  }

  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = undefined;
  }
}

interface Task {
  at: number;
  callback: () => void;
  every?: number;
}

/** Fake timers and clock: nothing runs until `advance` moves the time on. */
class FakeClock {
  time = 0;
  tasks = new Map<number, Task>();
  private nextHandle = 1;

  now = () => this.time;
  setTimeout = (callback: () => void, ms: number) => this.add({ at: this.time + ms, callback });
  setInterval = (callback: () => void, ms: number) => this.add({ at: this.time + ms, callback, every: ms });
  clearTimeout = (handle: number) => void this.tasks.delete(handle);
  clearInterval = (handle: number) => void this.tasks.delete(handle);

  private add(task: Task) {
    const handle = this.nextHandle++;
    this.tasks.set(handle, task);
    return handle;
  }

  /** Runs, in time order, every task due within the next `ms` milliseconds. */
  advance(ms: number) {
    const end = this.time + ms;
    for (;;) {
      let next: [number, Task] | undefined;
      for (const entry of this.tasks) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      const [handle, task] = next;
      this.time = task.at;
      if (task.every) task.at += task.every;
      else this.tasks.delete(handle);
      task.callback();
    }
    this.time = end;
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A tracker drawing into a hidden #request-stack, as index.html has it, on a fake clock. */
function setup() {
  const clock = new FakeClock();
  const stack = new FakeElement('div');
  stack.hidden = true;
  const root = new FakeElement('html');
  const doc = { createElement: (tag: string) => new FakeElement(tag) };
  const tracker = createRequestTracker({ doc, stack, root, now: clock.now, timers: clock });
  const labels = () => stack.children.map((pill) => pill.children[1]!.textContent);
  const offset = () => root.properties.get('--request-stack-offset');
  return { clock, stack, tracker, labels, offset };
}

test('the label is the name under a second, then the name and the whole seconds', () => {
  assert.equal(SLOW_AFTER_MS, 300);
  assert.equal(TICK_MS, 1000);
  assert.equal(formatRequestLabel('sync.run', 0), 'sync.run');
  assert.equal(formatRequestLabel('sync.run', 999), 'sync.run');
  assert.equal(formatRequestLabel('sync.run', 1000), 'sync.run · 1s');
  assert.equal(formatRequestLabel('langfuse.traces', 2999), 'langfuse.traces · 2s');
});

test('a request that settles before 300 ms never shows the stack and leaves no timer', async () => {
  const { clock, stack, tracker, offset } = setup();
  const request = deferred<string>();
  const tracked = tracker.track('sync.run', () => request.promise);
  assert.equal(tracker.active.size, 1);
  clock.advance(SLOW_AFTER_MS - 1);
  assert.equal(stack.hidden, true);
  assert.equal(stack.children.length, 0);
  request.resolve('done');
  assert.equal(await tracked, 'done', 'track returns what the request resolves to');
  clock.advance(5000);
  assert.equal(stack.hidden, true);
  assert.equal(stack.children.length, 0);
  assert.equal(offset(), '0px');
  assert.equal(tracker.active.size, 0);
  assert.equal(clock.tasks.size, 0, 'no timer is left');
});

test('a request pending at 300 ms gets a pill with a spinner and its name, then its elapsed seconds, until it succeeds', async () => {
  const { clock, stack, tracker, labels, offset } = setup();
  const request = deferred<void>();
  const tracked = tracker.track('langfuse.traces', () => request.promise);
  clock.advance(SLOW_AFTER_MS);
  assert.equal(stack.hidden, false);
  assert.equal(stack.children.length, 1);
  const pill = stack.children[0]!;
  assert.equal(pill.className, 'request-pill');
  assert.equal(pill.children[0]!.className, 'spinner');
  assert.equal(pill.children[0]!.attributes.get('aria-hidden'), 'true');
  assert.deepEqual(labels(), ['langfuse.traces']);
  assert.equal(offset(), '38px', 'the stack height plus 8px');
  assert.equal(clock.tasks.size, 1, 'one interval, the slow timer has fired');
  clock.advance(TICK_MS);
  assert.deepEqual(labels(), ['langfuse.traces · 1s']);
  clock.advance(TICK_MS);
  assert.deepEqual(labels(), ['langfuse.traces · 2s']);
  assert.equal(stack.children[0], pill, 'a redraw keeps the pill and changes its label only');
  request.resolve();
  await tracked;
  assert.equal(stack.children.length, 0);
  assert.equal(stack.hidden, true);
  assert.equal(offset(), '0px');
  assert.equal(clock.tasks.size, 0, 'the interval is cleared');
});

test('a slow request that fails loses its pill, and the failure reaches the caller', async () => {
  const { clock, stack, tracker } = setup();
  const request = deferred<void>();
  const tracked = tracker.track('doctor.run', () => request.promise);
  clock.advance(SLOW_AFTER_MS + 1500);
  assert.equal(stack.children.length, 1);
  request.reject(new Error('offline'));
  await assert.rejects(tracked, /offline/);
  assert.equal(stack.children.length, 0);
  assert.equal(stack.hidden, true);
  assert.equal(tracker.active.size, 0);
  assert.equal(clock.tasks.size, 0);
});

test('concurrent slow requests get a pill each, the same name included, oldest first, and one shared interval', async () => {
  const { clock, stack, tracker, labels, offset } = setup();
  const first = deferred<void>();
  const second = deferred<void>();
  const third = deferred<void>();
  const tracked = [tracker.track('sync.run', () => first.promise)];
  clock.advance(600);
  tracked.push(tracker.track('sync.run', () => second.promise));
  tracked.push(tracker.track('spec.tree', () => third.promise));
  clock.advance(SLOW_AFTER_MS);
  assert.deepEqual(labels(), ['sync.run', 'sync.run', 'spec.tree']);
  assert.equal(offset(), `${3 * 30 + 2 * 8 + 8}px`);
  assert.equal(clock.tasks.size, 1, 'one interval for all the pills');
  // The interval started when the first request turned slow, at 300 ms; it fires at 1300 ms.
  clock.advance(400);
  assert.deepEqual(labels(), ['sync.run · 1s', 'sync.run', 'spec.tree']);
  const oldest = stack.children[0];
  second.resolve();
  await tracked[1];
  assert.deepEqual(labels(), ['sync.run · 1s', 'spec.tree']);
  assert.equal(stack.children[0], oldest);
  third.reject(new Error('no'));
  await assert.rejects(tracked[2]!);
  assert.equal(stack.hidden, false);
  first.resolve();
  await tracked[0];
  assert.equal(stack.hidden, true);
  assert.equal(clock.tasks.size, 0);
});

test('without a #request-stack, requests are still tracked and leave no timer', async () => {
  const clock = new FakeClock();
  const tracker = createRequestTracker({ doc: { createElement: () => new FakeElement('div') }, stack: null, root: null, now: clock.now, timers: clock });
  const request = deferred<number>();
  const tracked = tracker.track('chat.send', () => request.promise);
  clock.advance(5000);
  request.resolve(7);
  assert.equal(await tracked, 7);
  assert.equal(clock.tasks.size, 0);
});

/** The body of the rule whose selector is exactly `selector`, with whitespace normalized. */
function ruleBody(css: string, selector: string): string | undefined {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, 'm'));
  return match?.[1]!.replace(/\s*:\s*/g, ': ').replace(/\s+/g, ' ').trim();
}

test('index.html has the #request-stack, and the renderer tracks every sendAction with it', async () => {
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('<div id="request-stack" role="status" aria-live="polite" hidden></div>'));
  const renderer = await readFile(new URL('../web/renderer.js', import.meta.url), 'utf8');
  assert.match(renderer, /import \{ createRequestTracker \} from '\.\/requests\.js'/);
  assert.ok(renderer.includes("stack: document.getElementById('request-stack'), root: document.documentElement"));
  assert.ok(renderer.includes('return requests.track(name, () => post({ action: { name, '), 'sendAction goes through the tracker');
});

test('the stylesheet stacks the pills at the bottom right, lets clicks through, and lifts #generating above them', async () => {
  const css = await readFile(new URL('../web/style.css', import.meta.url), 'utf8');
  const stack = ruleBody(css, '#request-stack');
  assert.ok(stack, 'web/style.css has a #request-stack rule');
  for (const declaration of [
    'position: fixed;',
    'bottom: 16px;',
    'right: 20px;',
    'z-index: 25;',
    'pointer-events: none;',
    'display: flex;',
    'flex-direction: column-reverse;',
    'gap: 8px;',
  ]) {
    assert.ok(stack.includes(declaration), `#request-stack has ${declaration}`);
  }
  assert.equal(ruleBody(css, '#request-stack[hidden]'), 'display: none;');
  assert.ok(ruleBody(css, '.request-pill'), 'web/style.css has a .request-pill rule');
  assert.ok(ruleBody(css, '#generating')?.includes('bottom: calc(16px + var(--request-stack-offset, 0px));'));
});
