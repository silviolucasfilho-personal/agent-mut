// The pieces of the Markdown view (`agent-mut render`): how a text, a button, a field or a picker reads. Also used by
// the converter of A2UI surfaces (`src/a2ui/markdown.ts`), so that both write them alike.

export const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, ' ').trim();
/** Text that must stay plain (it comes from a model): every character with a meaning in Markdown is escaped. */
export const plainMarkdown = (text: string): string => text.replace(/[\\`*_{}[\]<>#|~]/g, '\\$&');

export interface WriteOptions {
  /** Show the action behind every button, card and column. */
  actions?: boolean | undefined;
}

/** A text of one line, which cannot start a heading. */
export const line = (text: string): string => oneLine(text).replace(/^#+\s*/, '');
/** A text of one line that stays plain. */
export const plain = (text: string): string => plainMarkdown(oneLine(text));
export const caption = (text: string): string => (text ? `_${text}_` : '');
export const badge = (text: string): string => (oneLine(text) ? `\`${oneLine(text)}\`` : '');

/** The parts of one line; the empty ones are left out. */
export const inline = (...parts: string[]): string => parts.filter(Boolean).join(' · ');
/** Paragraphs; the empty ones are left out. */
export const paragraphs = (...parts: string[]): string => parts.filter(Boolean).join('\n\n');
/** A list, or `empty` in its place. */
export const list = (items: string[], empty = 'Nothing here.'): string => (items.length > 0 ? items.map((item) => `- ${item}`).join('\n') : `_${empty}_`);

/** Names a list or an object of the interface's data by its pointer; `agent-mut act` fills it in. */
export const pointer = (path: string): { '@path': string } => ({ '@path': path });

/** An action, written so that it can be passed to `agent-mut act`; empty unless actions are shown. */
export const action = (options: WriteOptions, name: string, context: Record<string, unknown> = {}): string =>
  options.actions ? ` → \`${name} ${JSON.stringify(context)}\`` : '';

export const button = (options: WriteOptions, label: string, name: string, context?: Record<string, unknown>): string => `[${label}${action(options, name, context)}]`;

export const field = (label: string, value: string, placeholder: string): string => `**${label}:** ${value ? oneLine(value) : `_${placeholder}_`}`;

/** A text that stays plain and keeps its lines. */
export const plainLines = (text: string): string => plainMarkdown(text.trim());

/** A field of several lines, quoted so that headings inside it are not taken for the interface's own. */
export function quoted(label: string, value: string, placeholder = 'empty'): string {
  const text = value.trim();
  if (!text) return `**${label}:** _${placeholder}_`;
  return paragraphs(
    `**${label}:**`,
    text
      .split('\n')
      .map((one) => (one ? `> ${one}` : '>'))
      .join('\n'),
  );
}

export const checkbox = (checked: boolean, label: string): string => `${checked ? '[x]' : '[ ]'} ${label}`;

/** A picker of any of `choices`, with the selected ones marked. */
export function multiPicker(label: string, choices: ReadonlyArray<{ value: string; label: string }>, selected: readonly string[]): string {
  const shown = choices.map((choice) => `${selected.includes(choice.value) ? '☑' : '☐'} ${plain(choice.label) || plain(choice.value)}`);
  return `**${label}:** ${shown.join(' ')}`;
}

/** A picker of one of `choices`, with the selected one marked. */
export function picker(label: string, choices: ReadonlyArray<{ value: string; label: string }>, selected: string): string {
  const shown = choices.map((choice) => `${choice.value === selected ? '◉' : '○'} ${plain(choice.label) || plain(choice.value)}`);
  return `**${label}:** ${shown.join(' ')}`;
}
