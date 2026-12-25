export function windowIdOf(win: {
  sessionStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
  addEventListener(type: 'pagehide' | 'pageshow', listener: () => void): void;
}): string;
