// The filter of the closing ("Done") column of the board: which finished specs are shown. Pure; it only chooses what
// to display and never changes a spec.

import type { Spec } from './store.ts';

/** `default` is the union of `7days` and `50`: the 7-day list, or the newest 50 when that shows more. */
export type DoneMode = 'default' | '7days' | '50' | 'all';

export const DONE_MODES: Array<{ value: DoneMode; label: string }> = [
  { value: 'default', label: 'Last 7 days or 50 issues' },
  { value: '7days', label: 'Last 7 days' },
  { value: '50', label: 'Last 50 issues' },
  { value: 'all', label: 'All' },
];

export const DEFAULT_DONE_MODE: DoneMode = 'default';
export const DONE_DAYS = 7;
export const DONE_LIMIT = 50;

/** When the spec entered the closing column; specs from before it was recorded fall back to their last update. */
export function completionTime(spec: Spec): number {
  const time = Date.parse(spec.completedAt ?? spec.updatedAt);
  return Number.isNaN(time) ? 0 : time;
}

/** The done specs to show, newest completion first, and how many there are in all. `now` is in ms. */
export function filterDone(done: Spec[], mode: DoneMode, now: number): { shown: Spec[]; total: number } {
  const sorted = [...done].sort((a, b) => completionTime(b) - completionTime(a) || a.id.localeCompare(b.id));
  const since = now - DONE_DAYS * 24 * 60 * 60 * 1000;
  const recent = sorted.filter((spec) => completionTime(spec) >= since).length;
  const count = mode === 'all' ? sorted.length : mode === '7days' ? recent : mode === '50' ? DONE_LIMIT : Math.max(recent, DONE_LIMIT);
  return { shown: sorted.slice(0, count), total: sorted.length };
}
