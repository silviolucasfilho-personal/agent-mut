export const SLOW_AFTER_MS: number;
export const TICK_MS: number;

export function elapsedLabel(name: string, ms: number): string;

export interface RequestTimers {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(run: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  now(): number;
}

export interface RequestStack {
  startRequest(key: string, name: string, startedAt?: number): void;
  endRequest(key: string): void;
  syncPendingActions(list: unknown): void;
}

export function createRequestStack(
  doc: { createElement(tag: string): any; documentElement?: { style?: { setProperty(name: string, value: string): void } } | null },
  host: any,
  timers?: Partial<RequestTimers>,
): RequestStack;
