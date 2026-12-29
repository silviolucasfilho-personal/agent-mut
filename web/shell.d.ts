export const BROWSER_TABS: Record<string, string>;
export function createShell(options: {
  el: (...args: unknown[]) => unknown;
  view: { tab(): string };
  hosts: unknown[];
}): {
  slot: unknown;
  active(titles: string[]): number;
  draw(titles: string[], active: number, shown: unknown, key: string, select: (index: number) => void): void;
};
