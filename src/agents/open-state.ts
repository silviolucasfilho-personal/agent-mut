// The server's copy of what is open, as plain state: the data of the app and of each open panel, by the id it has for
// `agent-mut act`, in the order they were opened. `agent-mut render`, automatic sync, the dependency picker's guard and
// unmarked actions read it, and it is written here (docs/panel-host.md).

import { setPointer } from '../core/json.ts';
import type { Json } from '../core/json.ts';

/** A value that was set in an open entry, or an entry that was closed. */
export type OpenChange = { id: string; path: string; value: Json } | { id: string; closed: true };

/** One of what is open, as `GET /api/snapshot` gives it. */
export interface OpenEntry {
  id: string;
  data: Json;
}

export class OpenState {
  private readonly entries = new Map<string, Json>();
  private readonly watchers: Array<(change: OpenChange) => void> = [];

  /** Tells `watcher` of each value set and each entry closed, after it happened. */
  watch(watcher: (change: OpenChange) => void): void {
    this.watchers.push(watcher);
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  /** In the order they were opened; opening one again moves it to the end. */
  ids(): string[] {
    return [...this.entries.keys()];
  }

  /** Everything that is open with what it holds, in the order of `ids()`. */
  all(): OpenEntry[] {
    return [...this.entries].map(([id, data]) => ({ id, data }));
  }

  /** What `id` holds, or undefined when it is not open. */
  data(id: string): Json | undefined {
    return this.entries.get(id);
  }

  open(id: string, data: Json): void {
    this.entries.delete(id);
    this.entries.set(id, structuredClone(data));
  }

  /** Sets the value at the JSON pointer `path` of an open one; it keeps its place. */
  set(id: string, path: string, value: Json): void {
    const data = this.entries.get(id);
    if (data === undefined) throw new Error(`Not open: ${id}`);
    this.entries.set(id, setPointer(data, path, structuredClone(value)));
    for (const watcher of this.watchers) watcher({ id, path, value });
  }

  close(id: string): void {
    if (!this.entries.delete(id)) return;
    for (const watcher of this.watchers) watcher({ id, closed: true });
  }
}
