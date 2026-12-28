// The state stream: server-sent events that only name what changed, so that an open page reads those areas again. Stored
// state is found by polling (whoever wrote it), state in memory is told by the running app (`notify`). A new connection
// is first told that everything changed, so nothing is ever replayed.

import { readdirSync, statSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { AREAS } from './areas.ts';

/** How often the stored state is looked at while a page is connected. */
export const POLL_MS = 1000;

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

/** The state directory under `state/`, and the project's Markdown files (what the Files area reads) under `files/`. */
function record(projectDir: string): Map<string, string> {
  const found = new Map<string, string>();
  scan(found, join(projectDir, '.agent-mut'), 'state/', (name) => IGNORED.test(name));
  const all = new Map<string, string>();
  scan(all, projectDir, 'files/', (name) => ['.git', 'node_modules', '.agent-mut'].includes(name.toLowerCase()));
  for (const [path, mark] of all) if (/\.(md|markdown)$/i.test(path)) found.set(path, mark);
  return found;
}

export class StateStream {
  private readonly projectDir: string;
  private readonly clean: (value: unknown) => unknown;
  private readonly pollMs: number;
  private readonly clients = new Set<ServerResponse>();
  private seen = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private waiting: { areas: Set<string>; specs: Set<string>; files: Set<string> } | undefined;

  /** `clean` is the redaction that every event goes through. */
  constructor(projectDir: string, clean: (value: unknown) => unknown, pollMs = POLL_MS) {
    this.projectDir = projectDir;
    this.clean = clean;
    this.pollMs = pollMs;
  }

  add(response: ServerResponse): void {
    // The record is taken before the first event, so that no change falls in between.
    if (!this.timer) {
      this.seen = record(this.projectDir);
      this.timer = setInterval(() => this.poll(), this.pollMs);
      this.timer.unref();
    }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    response.write('retry: 1000\n\n');
    this.write(response, { all: true, areas: AREAS.map((area) => area.name) });
    this.clients.add(response);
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

  close(): void {
    this.stop();
    for (const client of this.clients) client.end();
    this.clients.clear();
  }

  private stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private write(response: ServerResponse, event: unknown): void {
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

  private poll(): void {
    const next = record(this.projectDir);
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
