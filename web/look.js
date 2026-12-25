// How a component's style properties are read when it is drawn, kept free of DOM globals: the web renderer draws with
// it, and Customize compares screens with it. A value that draws as the default, or that is ignored, is left out.

const FLEX = { start: 'flex-start', center: 'center', end: 'flex-end', stretch: 'stretch', spaceBetween: 'space-between', spaceAround: 'space-around', spaceEvenly: 'space-evenly' };
/** What a Row, Column or List does without `justify` or `align` (web/style.css): these draw the same as nothing. */
const SAME_AS_NO_JUSTIFY = new Set(['flex-start', 'stretch']);
const SAME_AS_NO_ALIGN = new Set(['stretch']);
/** The tones that web/style.css gives a Badge. */
const TONES = new Set(['ok', 'warn', 'busy']);

/** The variants of each component that look different from its default. */
const VARIANTS = {
  Text: /^(h[1-5]|caption)$/,
  Button: /^(primary|borderless)$/,
  TextField: /^(longText|number|digits|obscured)$/,
  ChoicePicker: /^multipleSelection$/,
};

/**
 * The style of `component` as drawn: only what differs from the default. `tone` is the Badge's tone after its binding
 * is resolved.
 */
export function lookOf(component, tone = '') {
  const look = {};
  const type = component.component;
  if (typeof component.weight === 'number' && component.weight > 0) look.weight = component.weight;
  if (Object.hasOwn(VARIANTS, type) && VARIANTS[type].test(component.variant)) look.variant = component.variant;
  if (type === 'Text' && component.plain === true) look.plain = true;
  if (type === 'Row' || type === 'Column' || type === 'List') {
    const justify = Object.hasOwn(FLEX, component.justify) ? FLEX[component.justify] : undefined;
    const align = Object.hasOwn(FLEX, component.align) ? FLEX[component.align] : undefined;
    if (justify && !SAME_AS_NO_JUSTIFY.has(justify)) look.justify = justify;
    if (align && !SAME_AS_NO_ALIGN.has(align)) look.align = align;
  }
  if (type === 'List' && component.direction === 'horizontal') look.horizontal = true;
  if (type === 'Divider' && component.axis === 'vertical') look.vertical = true;
  if (type === 'Badge') {
    const name = String(tone).replace(/[^a-z]/g, '');
    if (TONES.has(name)) look.tone = name;
  }
  if (type === 'ChoicePicker' && component.displayStyle === 'chips') look.chips = true;
  return look;
}

/** What a List or a graph says when it has nothing to show and no `emptyText` of its own. */
export const EMPTY_TEXT = { List: 'Nothing here yet.', DependencyGraph: 'Nothing to show.' };
