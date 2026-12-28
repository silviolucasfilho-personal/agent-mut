type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };

export interface State {
  startId: string;
  repo: string;
}

export const ANSWER_LIMIT_MS: number;
export const RETRY_MS: number;
export const RELOADED_KEY: string;
export function stateOf(body: unknown): State;
export function waitForState(options: { requestState(): Promise<State>; wait(): Promise<void>; unanswered(): void; answered(): void }): Promise<State>;
export function createRecovery<Snapshot extends { startId: string }>(options: {
  identity(): State;
  requestState(): Promise<State>;
  requestSnapshot(): Promise<Snapshot>;
  rebuild(snapshot: Snapshot): void;
  keepDraft(): void;
  reload(): void;
  guard: Storage;
  wait(): Promise<void>;
  unanswered(): void;
  failed(): void;
}): { start(): Promise<void> };
export function pendingCloses(
  storage: Storage,
  repo: string,
): {
  ids(startId: string): string[];
  has(surfaceId: string, startId: string): boolean;
  add(surfaceId: string, startId: string, spec?: string): void;
  spec(surfaceId: string): string | undefined;
  remove(surfaceId: string, spec?: string): void;
};
