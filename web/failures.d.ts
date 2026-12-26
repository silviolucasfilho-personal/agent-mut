export const STATUS: '';
export const CONNECTION_LOST: string;
export const UNEXPECTED: string;

/** A report that waits to be written to the Activity log. */
export interface Report {
  text: string;
  window: number;
}

export type Answer = { reached: false; status?: undefined; body?: undefined } | { reached: true; status: number; body?: unknown };

export interface Failures {
  list(): Array<{ place: string; text: string }>;
  report(place: string, text: string): void;
  unreachable(place: string): void;
  status(line: unknown, written?: boolean): void;
  close(place: string): void;
  act(place: string): void;
  fallback(onScreen: (place: string) => boolean): void;
  send(id: string, place: string, name: string): void;
  answer(id: string, answer: Answer): Report[];
  result(result: { id: string; applied: boolean; failure?: string }): void;
  streamError(own?: boolean): void;
  streamOpen(): Report[];
  written(report: Report, ok: boolean): void;
}

export function createFailures(): Failures;

export function keepNotes<N extends { remove(): void }>(
  notes: Map<string, { text: string; node: N }>,
  list: Array<{ place: string; text: string }>,
  create: (failure: { place: string; text: string }) => N,
): Array<{ place: string; node: N }>;
