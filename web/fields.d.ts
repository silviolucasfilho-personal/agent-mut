export type FieldValue = string | boolean | string[];

export interface Field {
  key: string;
  at: string;
  pointer: string;
  kind: string;
  value: FieldValue;
  tab?: string;
}

export interface Held {
  drawn: FieldValue;
  shown: FieldValue;
  typed?: FieldValue;
  pointer: string;
  tab?: string;
}

export type FieldRecord = Record<string, Held>;
export type FieldValues = Record<string, FieldValue>;

export const FILLS: Record<string, string[]>;
export function fieldValue(kind: string, value: unknown): FieldValue;
export function listFields(
  components: ReadonlyMap<string, object>,
  data: unknown,
  surfaceId: string,
  activeTab?: (at: string) => number,
): { fields: Field[]; preview: boolean };
export function readPage(record: FieldRecord, current: FieldValues): FieldRecord;
export function merge(
  record: FieldRecord,
  current: FieldValues,
  fields: Array<{ key: string; value: FieldValue; pointer: string; tab?: string }>,
  options?: { temporary?: boolean },
): { values: FieldValues; record: FieldRecord };
export function forget(record: FieldRecord, keys: string[]): { values: FieldValues; record: FieldRecord };
export function leaveTab(record: FieldRecord, tab: string): FieldRecord;
export function submittedPaths(action: unknown, scope: string): string[];
export function sentValues(record: FieldRecord, action: unknown, scope: string): FieldValues;
export function forgetSent(record: FieldRecord, sent: FieldValues): { values: FieldValues; record: FieldRecord };
export function keptSpec(held: unknown, next: object): Record<string, unknown>;
