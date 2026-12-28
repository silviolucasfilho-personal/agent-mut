export const VIEW_KEY: string;
export interface BoardScroll {
  x: number;
  columns: Record<string, number>;
}
export function createViewState(storage: Pick<Storage, 'getItem' | 'setItem'>): {
  tab(): string;
  setTab(title: string): void;
  done(): string;
  setDone(mode: string): void;
  scroll(): BoardScroll;
  setScroll(scroll: BoardScroll): void;
};
