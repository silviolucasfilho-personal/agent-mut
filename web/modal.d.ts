export const MODAL_SURFACES: Set<string>;

export function placeSurface(
  doc: { createElement(tag: string): any; body: any },
  panelsHost: { prepend(node: any): void },
  surfaceId: string,
  panel: any,
  onClose: (surfaceId: string) => void,
): any;

export function topmostModal(doc: { body: { children: ArrayLike<any> } }): string | undefined;

export function closeTopmostOnEscape(
  doc: { body: { children: ArrayLike<any> } },
  event: { key: string; isComposing?: boolean; preventDefault(): void },
  onClose: (surfaceId: string) => void,
): boolean;
