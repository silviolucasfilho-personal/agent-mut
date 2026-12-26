export const FRAME_SANDBOX: string;
export const FRAME_CSP: string;
export const FRAME_LABEL: string;
export const DATA_ID: string;
export const MIN_HEIGHT: number;
export const MAX_HEIGHT: number;
export const MAX_BYTES: number;
export const SOURCE_TOO_LARGE: string;
export const DATA_TOO_LARGE: string;

export function utf8Bytes(text: string): number;
export function sourceTooLarge(source: string): boolean;
export function dataTooLarge(data: unknown): boolean;
export function frameRefusal(reason: string): string;
export function frameDocument(source: string, data: unknown): string;
export function reportedHeight(message: unknown): number | undefined;
export function buildFrameNode(
  doc: { createElement(tag: string): any },
  options: { key: string; source: string; data?: unknown; title?: string; height?: unknown },
): any;
export function replaceKeepingFrames(body: any, root: any): void;
