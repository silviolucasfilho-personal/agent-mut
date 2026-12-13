// Publish guardrails: the paths an agent may never change and the size above which
// a change waits for a person. This directory is itself protected by default.
//
// Matching rules for a protected path (relative to the repository root):
//   `dir/`       the directory and everything under it
//   `file.txt`   that file, or a directory of that name and everything under it
//   `*` `?`      a glob: `*` is any text inside one directory level, `?` one character
//                there, `**` any text across directories (`**/` also matches no directory)

export interface Guardrails {
  protectedPaths: string[];
  sizeLimits: { maxFiles: number; maxLines: number };
}

/** A file of a change, with the lines it adds and removes (0 for a binary file). */
export interface ChangedFile {
  path: string;
  added: number;
  removed: number;
}

/** Always enforced, also when an admin removes it from the stored list: workflow files run with the repository's secrets. */
export const ALWAYS_PROTECTED = '.github/';

/** The guardrails that apply until an admin changes them. */
export const DEFAULT_GUARDRAILS: Guardrails = {
  protectedPaths: [ALWAYS_PROTECTED, 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'src/guardrails/'],
  sizeLimits: { maxFiles: 50, maxLines: 1000 },
};

const MAX_ENTRIES = 200;
const MAX_ENTRY = 200;

/** The guardrails in force: `.github/` is always in the list. */
export function effectiveGuardrails(stored: Guardrails | undefined): Guardrails {
  const base = stored ?? DEFAULT_GUARDRAILS;
  const protectedPaths = base.protectedPaths.includes(ALWAYS_PROTECTED) ? base.protectedPaths : [ALWAYS_PROTECTED, ...base.protectedPaths];
  return { protectedPaths, sizeLimits: base.sizeLimits };
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/**
 * Guardrails from untrusted input: a part that is left out keeps its value in `base`.
 * Throws an Error that says what is wrong.
 */
export function readGuardrails(input: unknown, base: Guardrails = DEFAULT_GUARDRAILS): Guardrails {
  const source = record(input) ?? {};
  let protectedPaths = base.protectedPaths;
  if (source.protectedPaths !== undefined) {
    const raw = typeof source.protectedPaths === 'string' ? source.protectedPaths.split('\n') : source.protectedPaths;
    if (!Array.isArray(raw) || raw.length > MAX_ENTRIES || raw.some((entry) => typeof entry !== 'string')) {
      throw new Error(`The protected paths must be a list of at most ${MAX_ENTRIES} paths.`);
    }
    protectedPaths = [...new Set((raw as string[]).map((entry) => entry.trim().replace(/^\.?\/+/, '')).filter(Boolean))];
    if (protectedPaths.some((entry) => entry.length > MAX_ENTRY || entry.split('/').includes('..'))) {
      throw new Error(`A protected path must be at most ${MAX_ENTRY} characters and must not contain "..".`);
    }
  }
  const limits = record(source.sizeLimits);
  const figure = (key: 'maxFiles' | 'maxLines'): number => {
    const raw = limits?.[key];
    if (raw === undefined) return base.sizeLimits[key];
    const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100_000_000) {
      throw new Error(`The size limit ${key} must be a positive whole number.`);
    }
    return value;
  };
  return { protectedPaths, sizeLimits: { maxFiles: figure('maxFiles'), maxLines: figure('maxLines') } };
}

function globToRegExp(glob: string): RegExp {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        source += '(?:.*/)?';
        i += 2;
      } else {
        source += '.*';
        i += 1;
      }
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}(?:/.*)?$`, 's');
}

/** Whether a path, relative to the repository root, matches one entry of the protected list. */
export function matchesProtected(path: string, entry: string): boolean {
  const clean = entry.replace(/^\.?\/+/, '');
  if (!clean) return false;
  if (/[*?]/.test(clean)) return globToRegExp(clean.replace(/\/+$/, '')).test(path);
  const dir = clean.replace(/\/+$/, '');
  return path === dir || path.startsWith(`${dir}/`);
}

/**
 * Why a change must not be published: one reason per rule it breaks, none when it is
 * allowed. A rename or a deletion lists each path it touches, so the old path counts too.
 */
export function checkGuardrails(changed: ChangedFile[], settings: Guardrails): string[] {
  const { protectedPaths, sizeLimits } = effectiveGuardrails(settings);
  const reasons: string[] = [];
  const hits = [...new Set(changed.map((file) => file.path).filter((path) => protectedPaths.some((entry) => matchesProtected(path, entry))))];
  if (hits.length > 0) {
    const shown = hits.slice(0, 10).map((path) => `\`${path}\``).join(', ');
    reasons.push(`The change touches ${hits.length === 1 ? 'the protected path' : 'protected paths'} ${shown}${hits.length > 10 ? ` and ${hits.length - 10} more` : ''}, which an agent may not publish.`);
  }
  const files = new Set(changed.map((file) => file.path)).size;
  const lines = changed.reduce((sum, file) => sum + file.added + file.removed, 0);
  if (files > sizeLimits.maxFiles || lines > sizeLimits.maxLines) {
    reasons.push(
      `The change is too large: ${files} file${files === 1 ? '' : 's'} and ${lines} line${lines === 1 ? '' : 's'} (added plus removed); the limit is ${sizeLimits.maxFiles} files and ${sizeLimits.maxLines} lines, so it waits for a person.`,
    );
  }
  return reasons;
}
