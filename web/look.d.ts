export interface Look {
  weight?: number;
  variant?: string;
  plain?: true;
  justify?: string;
  align?: string;
  horizontal?: true;
  vertical?: true;
  tone?: string;
  chips?: true;
}

export function lookOf(component: { component: string; [property: string]: unknown }, tone?: string): Look;

export const EMPTY_TEXT: { List: string; DependencyGraph: string };
