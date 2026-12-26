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
  status(line: unknown): void;
  close(place: string): void;
  act(place: string): void;
  fallback(onScreen: (place: string) => boolean): void;
  send(id: string, place: string, name: string): void;
  answer(id: string, answer: Answer): Report[];
  result(result: { id: string; applied: boolean; failure?: string }): void;
  streamError(): void;
  streamOpen(): Report[];
  written(report: Report, ok: boolean): void;
}

export function createFailures(): Failures;
