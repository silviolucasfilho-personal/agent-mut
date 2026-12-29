// The state stream: server-sent events that name what changed, so that an open page reads those areas again. Stored
// state is found by polling (whoever wrote it), state in memory is told by the running app (`notify`). A new connection
// is first told that everything changed, so no change is ever replayed.
//
// An event may also carry what no read can give (`send`): the result of an action, the panel that a late answer opens,
// and each write of the status line. Those of actions are kept for a while and sent again to a new connection, since a
// page may post an action while its stream is being opened again; the page takes each one once.

import { readdirSync, statSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { listMarkdownFiles } from '../core/files.ts';
import { AREAS } from './areas.ts';

/** How often the stored state is looked at while a page is connected. */
export const POLL_MS = 1000;
/** How long, and how many of, the messages of actions are kept for a connection that comes later. */
export const KEEP_MS = 60_000;
const KEEP_COUNT = 200;

/**
 * What the scan of the state directory skips: temporary write files, lock files, and the checkouts that agents work in,
 * which no screen shows and which can be very large.
 */
const IGNORED = /(\.tmp|\.lock)$|^(worktrees|sessions)$/;

export interface Changed {
  areas: Iterable<string>;
  spec?: string;
  file?: string;
}

/** Records the modification time and size of each file below `dir` that `skip` does not leave out, under `prefix`. */
function scan(record: Map<string, string>, dir: string, prefix: string, skip: (name: string, path: string) => boolean): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = `${prefix}${entry.name}`;
    if (skip(entry.name, path)) continue;
    if (entry.isDirectory()) scan(record, join(dir, entry.name), `${path}/`, skip);
    else {
      try {
        const found = statSync(join(dir, entry.name));
        record.set(path, `${found.mtimeMs} ${found.size}`);
      } catch {
        // Gone since the directory was read.
      }
    }
  }
}

/** The Markdown files are listed anew (a walk of the project and a call of Git) only every this many polls. */
export const LIST_EVERY = 10;

/** The files of the state directory that its own scan records; the checkouts of agents are not among them. */
const SCANNED = /^\.agent-mut\/(?!(worktrees|sessions)\/)/;

/** What the Files area lists and the scan of the state directory does not see; undefined when it cannot be listed. */
function markdownFiles(projectDir: string): string[] | undefined {
  try {
    return listMarkdownFiles(projectDir).filter((path) => !SCANNED.test(path));
  } catch {
    return undefined;
  }
}

export class StateStream {
  private readonly projectDir: string;
  private readonly clean: (value: unknown) => unknown;
  private readonly pollMs: number;
  private readonly clients = new Set<ServerResponse>();
  private seen = new Map<string, string>();
  private listed: string[] = [];
  private polls = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private waiting: { areas: Set<string>; specs: Set<string>; files: Set<string> } | undefined;
  private closed = false;
  /** The messages of actions that a new connection gets too, oldest first. */
  private kept: Array<{ at: number; event: unknown }> = [];

  /** `clean` is the redaction that every event goes through. */
  constructor(projectDir: string, clean: (value: unknown) => unknown, pollMs = POLL_MS) {
    this.projectDir = projectDir;
    this.clean = clean;
    this.pollMs = pollMs;
  }

  /** Whether a page is connected. */
  get watched(): boolean {
    return this.clients.size > 0;
  }

  add(response: ServerResponse): void {
    // A request that arrives while the server is stopping.
    if (this.closed) {
      response.end();
      return;
    }
    // The record is taken before the first event, so that no change falls in between.
    if (!this.timer) {
      this.polls = 0;
      this.seen = this.record();
      this.timer = setInterval(() => this.poll(), this.pollMs);
      this.timer.unref();
    }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    response.write('retry: 1000\n\n');
    this.clients.add(response);
    this.write(response, { all: true, areas: AREAS.map((area) => area.name) });
    const since = Date.now() - KEEP_MS;
    for (const { at, event } of this.kept) if (at >= since) this.write(response, event);
    response.on('close', () => {
      this.clients.delete(response);
      if (this.clients.size === 0) this.stop();
    });
  }

  /** Tells the connected pages of a change; those of one turn go out as one event. */
  notify({ areas, spec, file }: Changed): void {
    if (this.clients.size === 0) return;
    if (!this.waiting) {
      this.waiting = { areas: new Set(), specs: new Set(), files: new Set() };
      setImmediate(() => this.flush());
    }
    for (const area of areas) this.waiting.areas.add(area);
    if (spec) this.waiting.specs.add(spec);
    if (file) this.waiting.files.add(file);
  }

  /**
   * Sends `message` to the connected pages at once, as an event that names no area. With `keep`, a page that connects
   * within `KEEP_MS` gets it too.
   */
  send(message: Record<string, unknown>, keep = false): void {
    if (this.closed) return;
    const event = { areas: [], ...message };
    if (keep) {
      const since = Date.now() - KEEP_MS;
      this.kept = [...this.kept.filter((one) => one.at >= since), { at: Date.now(), event }].slice(-KEEP_COUNT);
    }
    for (const client of this.clients) this.write(client, event);
  }

  close(): void {
    this.closed = true;
    this.stop();
    for (const client of this.clients) client.end();
    this.clients.clear();
  }

  private stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private write(response: ServerResponse, event: unknown): void {
    if (response.writableEnded || response.destroyed) {
      this.clients.delete(response);
      return;
    }
    response.write(`data: ${JSON.stringify(this.clean(event))}\n\n`);
  }

  private flush(): void {
    const changed = this.waiting;
    this.waiting = undefined;
    if (!changed || changed.areas.size === 0) return;
    const all = changed.areas.size === AREAS.length;
    const event = {
      ...(all ? { all } : {}),
      areas: [...changed.areas],
      ...(changed.specs.size > 0 ? { specs: [...changed.specs] } : {}),
      ...(changed.files.size > 0 ? { files: [...changed.files] } : {}),
    };
    for (const client of this.clients) this.write(client, event);
  }

  /** The state directory under `state/`, and the Markdown files that the Files area lists under `files/`. */
  private record(): Map<string, string> {
    const found = new Map<string, string>();
    scan(found, join(this.projectDir, '.agent-mut'), 'state/', (name) => IGNORED.test(name));
    if (this.polls++ % LIST_EVERY === 0) this.listed = markdownFiles(this.projectDir) ?? this.listed;
    for (const path of this.listed) {
      try {
        const file = statSync(join(this.projectDir, path));
        found.set(`files/${path}`, `${file.mtimeMs} ${file.size}`);
      } catch {
        // Gone since it was listed.
      }
    }
    return found;
  }

  private poll(): void {
    const next = this.record();
    const changed = [...new Set([...this.seen.keys(), ...next.keys()])].filter((path) => this.seen.get(path) !== next.get(path));
    this.seen = next;
    for (const path of changed) {
      if (path.startsWith('files/')) {
        const file = path.slice('files/'.length);
        this.notify({ areas: AREAS.filter((area) => area.markdown).map((area) => area.name), file });
        continue;
      }
      const inState = path.slice('state/'.length);
      const named = AREAS.filter((area) => area.stored.some((name) => inState === name || inState.startsWith(`${name}/`)));
      const spec = /^(?:specs|comments)\/([A-Za-z0-9_-]+)\.(?:md|json)$/.exec(inState)?.[1];
      // A file that no area names: everything may have changed.
      this.notify({ areas: (named.length > 0 ? named : AREAS).map((area) => area.name), spec });
    }
  }
}
