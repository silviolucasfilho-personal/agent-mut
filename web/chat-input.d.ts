type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
type KeyEvent = { key: string; isComposing?: boolean; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean };

export const NARROW_LIMIT: number;
export const DEFAULT_WIDTH: number;
export const MIN_WIDTH: number;
export const MAX_WIDTH: number;
export function isDocked(surfaceId: string, windowWidth: number): boolean;
export function clampWidth(value: unknown): number;
export function projectStorage(storage: Storage, repo: string): Storage;
export function loadOpen(storage: Storage): boolean;
export function saveOpen(storage: Storage, open: boolean): void;
export function loadWidth(storage: Storage): number;
export function saveWidth(storage: Storage, width: number): void;
export function loadDraft(storage: Storage): string;
export function saveDraft(storage: Storage, text: string): void;
export function loadLast(storage: Storage): string;
export function saveLast(storage: Storage, text: string): void;
export function fieldKey(event: KeyEvent, value: string, last: string): 'send' | 'recall' | undefined;
type Field = { value: string };
export function handleFieldKey(
  event: KeyEvent & { preventDefault(): void },
  field: Field,
  options: { storage: Storage; last: string; send(text: string): void; change(value: string): void },
): 'send' | 'recall' | undefined;
export function startingText(storage: Storage, fromAgents: unknown): string;
export function keepField<T extends Field & { replaceWith(node: T): void }>(old: T | null | undefined, fresh: T | null | undefined, wanted: unknown): T | null | undefined;
export function shouldReopen(wasOpen: boolean, isOpen: boolean): boolean;
export function isFocusShortcut(event: KeyEvent, typing: boolean): boolean;
export function isTyping(element: { tagName?: string; isContentEditable?: boolean } | null | undefined): boolean;
export function chatPanel(deps: Record<string, any>, panel: Record<string, any>): { areas: string[]; url(): string; draw(data: any, ui: any): unknown };
