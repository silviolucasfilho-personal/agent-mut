export function deepEqual(a: unknown, b: unknown): boolean;

export function createRedrawQueue<T>(options: {
  schedule: (fn: () => void) => void;
  redraw: (surface: T) => void;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  pressTimeout?: number;
  grace?: number;
}): {
  mark(surface: T): void;
  now(surface: T): void;
  forget(surface: T): void;
  pressStart(): void;
  pressEnd(): void;
  isPressing(): boolean;
};
