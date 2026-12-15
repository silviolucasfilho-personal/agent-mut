export interface TreeRow {
  id: string;
  label: string;
  depth: number;
  hasChildren: boolean;
  isExpanded: boolean;
  parentId: string | null;
}

export function visibleRows(nodes: unknown, expanded: unknown, maxDepth?: number): TreeRow[];

export function toggleExpanded(expanded: string[], id: string): string[];

export function treeKey(
  rows: TreeRow[],
  focusedId: string | undefined,
  expanded: unknown,
  key: string,
): { focusedId: string; expanded: string[]; select?: string } | undefined;
