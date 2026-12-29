// JSON values and JSON Pointer (RFC 6901) helpers.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export function pointerSegments(pointer: string): string[] {
  if (pointer === '' || pointer === '/') return [];
  if (!pointer.startsWith('/')) throw new Error(`Not an absolute JSON Pointer: ${pointer}`);
  return pointer
    .slice(1)
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** The value at `pointer`, or undefined when there is none. */
export function getPointer(model: Json, pointer: string): Json | undefined {
  let node: Json | undefined = model;
  for (const segment of pointerSegments(pointer)) {
    if (node === null || typeof node !== 'object') return undefined;
    node = Array.isArray(node) ? node[Number(segment)] : Object.hasOwn(node, segment) ? node[segment] : undefined;
  }
  return node;
}

/**
 * Replaces every {"@path": "/pointer"} in an action context with the value at that pointer, the way the browser does
 * when a button is pressed. A pointer without a leading slash is read from `scope`.
 */
export function resolveRefs(value: Json, dataModel: Json, scope = ''): Json {
  if (Array.isArray(value)) return value.map((item) => resolveRefs(item, dataModel, scope));
  if (value === null || typeof value !== 'object') return value;
  const path = value['@path'];
  if (typeof path === 'string') return getPointer(dataModel, path.startsWith('/') ? path : `${scope}/${path}`) ?? null;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveRefs(item, dataModel, scope)]));
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Returns the model with `value` written at `pointer`; a null value deletes the key. */
export function setPointer(model: Json, pointer: string, value: Json): Json {
  const segments = pointerSegments(pointer);
  if (segments.length === 0) return value;
  if (segments.some((segment) => FORBIDDEN_KEYS.has(segment))) throw new Error(`Forbidden JSON Pointer: ${pointer}`);
  const root: Json = model !== null && typeof model === 'object' ? model : {};
  let node = root as Record<string, Json> | Json[];
  for (const segment of segments.slice(0, -1)) {
    const container = node as Record<string, Json>;
    const next = container[segment];
    if (next === null || typeof next !== 'object') container[segment] = {};
    node = container[segment] as Record<string, Json>;
  }
  const last = segments[segments.length - 1]!;
  if (value === null) {
    if (Array.isArray(node)) node.splice(Number(last), 1);
    else delete node[last];
  } else {
    (node as Record<string, Json>)[last] = value;
  }
  return root;
}
