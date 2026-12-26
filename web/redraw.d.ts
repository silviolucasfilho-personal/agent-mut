export function deepEqual(a: unknown, b: unknown): boolean;
export function getPointer(data: unknown, pointer: string): unknown;
export function absolutePointer(pointer: string, scope: string): string;
export function setPointer(data: unknown, pointer: string, value: unknown): unknown;

export interface SurfaceState {
  components: Map<string, { id: string } & Record<string, unknown>>;
  data: unknown;
}
export function applyUpdate(surface: SurfaceState, message: Record<string, any>): boolean;
export function keep<N>(ui: Map<string, unknown>, key: string, stamp: string, build: () => N): N;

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
