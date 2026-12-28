export declare const DRAFTS_KEY: string;
export declare const CHANGED: string;
export declare const DELETED: string;
export declare const HIDDEN: string;

export interface Saved {
  base: unknown;
  fields: any;
}

export declare function columnBase(column: Record<string, any>): Record<string, any>;
export declare function columnForm(column: Record<string, any>): Record<string, any>;
export declare function rulesBase(rows: Array<Record<string, any>>): Record<string, any>;
export declare function agentForm(agent: Record<string, any>): Record<string, any>;

export declare function createDrafts(
  storage: { getItem(key: string): string | null; setItem(key: string, value: string): void },
  options?: { startId?: () => string; now?: () => number },
): {
  get(slot: string): { value: any; base?: any } | undefined;
  drop(slot: string): void;
  busy(slot: string): boolean;
  slots(prefix: string): string[];
  edit(slot: string, base: unknown, value: unknown): void;
  status(slot: string, current: Saved | null): 'none' | 'ok' | 'changed' | 'deleted';
  keepMine(slot: string, current: Saved | null): void;
  send(slot: string, what?: { base?: unknown; op?: { add?: string; remove?: string; move?: { id: string; step: number }; copy?: boolean } }): void;
  answered(slot: string, applied: boolean): void;
  read(slot: string, current: Saved | null): boolean;
  keepExisting(existing: { agents: string[]; critics: string[]; columns: string[] }): boolean;
  unmarkedCritic(name: string): void;
  deletedAgent(name: string): void;
  removedColumn(id: string): void;
};
