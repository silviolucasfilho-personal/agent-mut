type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
export interface DockState {
  open: boolean;
  docked: boolean;
  width: number;
}

export const MIN_WIDTH: number;
export const MAX_WIDTH: number;
export const WIDTH_STEP: number;
export function restoreDock(kept: Record<string, unknown> | undefined, storage: Storage): DockState;
export function saveDock(view: { setPart(name: string, values: Record<string, unknown>): void }, storage: Storage, changes: Partial<DockState>): void;
export function canDock(windowWidth: number): boolean;
export function isDockedNow(state: Pick<DockState, 'docked'>, windowWidth: number): boolean;
export function keyWidth(width: number, key: string): number | undefined;
export function pointerWidth(windowWidth: number, clientX: number): number;
