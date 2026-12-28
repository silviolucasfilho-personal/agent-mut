export interface BoardAsk {
  done: string;
  startId: string;
}
export const READ_FAILED: string;
export const READ_LOST: string;
export function createBoardReads<Body, Ask extends { startId: string } = BoardAsk>(deps: {
  current(): Ask;
  request(asked: Ask): Promise<{ status: number; body?: Body }>;
  draw(body: Body): void;
  held(): boolean;
  stale(): void;
  failed(message: string): void;
  replaces?: boolean;
  missing?(): void;
}):{ read(): Promise<void>; outdate(): void; flush(): void };
