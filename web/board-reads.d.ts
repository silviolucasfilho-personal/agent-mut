export interface BoardAsk {
  done: string;
  startId: string;
}
export function createBoardReads<Body>(deps: {
  current(): BoardAsk;
  request(asked: BoardAsk): Promise<{ status: number; body?: Body }>;
  draw(body: Body): void;
  held(): boolean;
  stale(): void;
}): { read(): Promise<void>; outdate(): void; flush(): void };
