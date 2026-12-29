// The server's copy of what is open, as plain state: the data of the app and of each open panel, by the id it has for
// `agent-mut act`, in the order they were opened. `agent-mut render`, automatic sync, the dependency picker's guard and
// unmarked actions read it (docs/panel-host.md). The surfaces keep their data here and do not own it.

import { setPointer } from '../a2ui/protocol.ts';
import type { Json } from '../a2ui/protocol.ts';

export class OpenState {
  private readonly entries = new Map<string, Json>();

  has(id: string): boolean {
    return this.entries.has(id);
  }

  /** In the order they were opened; opening one again moves it to the end. */
  ids(): string[] {
    return [...this.entries.keys()];
  }

  /** What `id` holds, or undefined when it is not open. */
  data(id: string): Json | undefined {
    return this.entries.get(id);
  }

  open(id: string, data: Json): void {
    this.entries.delete(id);
    this.entries.set(id, data);
  }

  /** Sets the value at the JSON pointer `path` of an open one; it keeps its place. */
  set(id: string, path: string, value: Json): void {
    const data = this.entries.get(id);
    if (data === undefined) throw new Error(`Not open: ${id}`);
    this.entries.set(id, setPointer(data, path, structuredClone(value)));
  }

  close(id: string): void {
    this.entries.delete(id);
  }
}
