export interface BoardAsk {
  done: string;
  startId: string;
}
export const READ_FAILED: string;
export const READ_LOST: string;
export function createBoardReads<Body>(deps: {
  current(): BoardAsk;
  request(asked: BoardAsk): Promise<{ status: number; body?: Body }>;
  draw(body: Body): void;
  held(): boolean;
  stale(): void;
  failed(message: string): void;
}): { read(): Promise<void>; outdate(): void; flush(): void };
