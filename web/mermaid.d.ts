export type MermaidResult = { state: 'loading' } | { state: 'ready'; svg: string } | { state: 'error'; error: string };

export interface MermaidLibrary {
  initialize(config: Record<string, unknown>): void;
  render(id: string, source: string): Promise<{ svg: string }>;
}

export function stripRemoteElements(svg: string): string;

export function mermaidTheme(prefersDark: boolean): 'light' | 'dark';

export function buildMermaidNode(
  doc: { createElement(tag: string): any },
  result: MermaidResult,
  options: { source: string; label: string },
): any;

export function createMermaidEngine(options: {
  load: () => Promise<MermaidLibrary>;
  cleanup?: (id: string) => void;
  onChange?: () => void;
  maxEntries?: number;
}): {
  get(source: string, theme: 'light' | 'dark'): MermaidResult;
  size(): number;
};
