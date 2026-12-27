// The agent-mut catalog: the part of the A2UI basic catalog that the bundled renderer
// implements, plus the kanban components. Agents (and the language model) may only
// emit components declared here; validateComponents() enforces it.

import { dataTooLarge, sourceTooLarge } from '../../web/html-frame.js';
import { FIELDS, validateView } from '../core/dataview.ts';
import type { Component, Json } from './protocol.ts';

export const CATALOG_ID = 'urn:agent-mut:catalog:v1';

interface ComponentSpec {
  description: string;
  required: string[];
  optional: string[];
  /** Properties that hold a single component id. */
  childProps?: string[];
  /** Properties that hold a ChildList (array of ids or a template). */
  childListProps?: string[];
  enums?: Record<string, string[]>;
}

const ALIGN = ['start', 'center', 'end', 'stretch'];
const JUSTIFY = ['start', 'center', 'end', 'spaceBetween', 'spaceAround', 'spaceEvenly', 'stretch'];

export const COMPONENTS: Record<string, ComponentSpec> = {
  Text: {
    description: 'Text with simple Markdown (bold, italic, code, links, # headings). With plain: true the text is shown exactly as written.',
    required: ['text'],
    optional: ['variant', 'plain'],
    enums: { variant: ['body', 'caption', 'h1', 'h2', 'h3', 'h4', 'h5'] },
  },
  Image: { description: 'An image.', required: ['url'], optional: ['description', 'fit', 'variant'] },
  MarkdownDocument: {
    description:
      'A whole Markdown document: headings, lists, task lists, tables, quotes, code blocks, links (http, https, mailto) and https images. source is the Markdown text; HTML in it is shown as text.',
    required: ['source'],
    optional: [],
  },
  HtmlFrame: {
    description:
      'A free HTML page with its own layout and script, in an isolated frame without actions. The page cannot read ' +
      'the board, cookies or storage and cannot load or send requests, but the browser does not block connection ' +
      'hints, so a page can leak its own content and the data passed to it through host names; open only free HTML ' +
      'pages you trust. ' +
      'Use it only when the request asks for a free HTML page; never otherwise. source is the whole HTML document as ' +
      'literal text (never a data binding), at most 200 KB, with all CSS and script inline; no library can be loaded. ' +
      'title is the accessible name. height is in pixels, at most 800; without it the frame follows its content. ' +
      'data (a value or a binding, at most 200 KB as JSON) is what the script reads with ' +
      'JSON.parse(document.getElementById("agent-mut-data").textContent).',
    required: ['source'],
    optional: ['title', 'height', 'data'],
  },
  Row: {
    description: 'Lays children out horizontally.',
    required: ['children'],
    optional: ['justify', 'align'],
    childListProps: ['children'],
    enums: { justify: JUSTIFY, align: ALIGN },
  },
  Column: {
    description: 'Lays children out vertically.',
    required: ['children'],
    optional: ['justify', 'align'],
    childListProps: ['children'],
    enums: { justify: JUSTIFY, align: ALIGN },
  },
  List: {
    description:
      'A scrolling list of children. With stickToEnd: true the list stays scrolled to its end when its items change, ' +
      'unless the user had scrolled away from the end (a chat, a log).',
    required: ['children'],
    optional: ['direction', 'align', 'stickToEnd', 'emptyText'],
    childListProps: ['children'],
    enums: { direction: ['vertical', 'horizontal'], align: ALIGN },
  },
  Card: { description: 'A raised container with exactly one child.', required: ['child'], optional: [], childProps: ['child'] },
  Tabs: { description: 'Tabbed panels: tabs is [{title, child}].', required: ['tabs'], optional: [] },
  Divider: { description: 'A separator line.', required: [], optional: ['axis'], enums: { axis: ['horizontal', 'vertical'] } },
  Button: {
    description: 'A button. action is {event: {name, context}}; child is the id of a Text label. disabledFor: as on TextField.',
    required: ['child', 'action'],
    optional: ['variant', 'disabledFor'],
    childProps: ['child'],
    enums: { variant: ['default', 'primary', 'borderless'] },
  },
  TextField: {
    description:
      'A text input. value is a two-way data binding. The digits variant is a text input with a numeric keyboard, which keeps what is typed. disabledFor {value: binding to a list, values: [...]} switches the field off while that list holds one of the values.',
    required: ['label', 'value'],
    optional: ['placeholder', 'variant', 'disabledFor'],
    enums: { variant: ['shortText', 'longText', 'number', 'digits', 'obscured'] },
  },
  CheckBox: { description: 'A boolean toggle. value is a two-way data binding.', required: ['label', 'value'], optional: [] },
  ChoicePicker: {
    description:
      'Pick from options [{label, value, disabled?}]. value is a two-way binding to a list of strings. disabledFor {value: binding to a list, values: [...]} switches the whole picker off while that list holds one of the values. action, when set, is sent after the choice changes (bind the value in its context to send the new choice).',
    required: ['options', 'value'],
    optional: ['label', 'variant', 'displayStyle', 'disabledFor', 'action'],
    enums: { variant: ['mutuallyExclusive', 'multipleSelection'], displayStyle: ['checkbox', 'chips'] },
  },
  Badge: {
    description: 'A small status pill.',
    required: ['text'],
    optional: ['tone'],
  },
  Mermaid: {
    description:
      'A diagram drawn from Mermaid text (flowchart, sequence, class diagram and so on). source is the Mermaid text, ' +
      'for example "flowchart TD\\n  A --> B". title is the accessible label. If the source is invalid, it is shown as text.',
    required: ['source'],
    optional: ['title'],
  },
  DependencyGraph: {
    description:
      'A read-only directed graph. nodes is [{id, title, state, missing, cycle}], edges is [{from, to, cycle}] drawn with an arrowhead at `to`. ' +
      'Nodes and edges with cycle true are marked; a node with missing true is labelled "missing" and cannot be selected. ' +
      "When a node is selected, action is sent with the node's id added to its context under the key `id`. emptyText is shown without nodes.",
    required: ['nodes', 'edges'],
    optional: ['action', 'emptyText'],
  },
  Tree: {
    description:
      'A collapsible tree. nodes is [{id, label, detail?, children?}], children having the same shape. selected is a two-way binding to the id of the ' +
      'selected node; expanded is the list of ids that start open. The arrow of a node (or ArrowRight/ArrowLeft) opens and closes it; its label ' +
      "(or Enter) selects it. When a node is selected, action is sent with the node's id added to its context under the key `id`.",
    required: ['nodes'],
    optional: ['selected', 'expanded', 'action'],
  },
  KanbanColumn: {
    description:
      'A board column that accepts dropped KanbanCards. When a card is dropped, dropAction is sent with the ' +
      "card's dragData added to its context under the key `card`.",
    required: ['title', 'children'],
    optional: ['count', 'dropAction'],
    childListProps: ['children'],
  },
  KanbanCard: {
    description: 'A draggable card with one child. dragData identifies the card; action runs when it is opened.',
    required: ['child', 'dragData'],
    optional: ['action'],
    childProps: ['child'],
  },
};

// `view` is checked apart (`viewProblems`): it is allowed only on a list bound to the specs of a generated screen.
// `hiddenText` is set by agent-mut on a list with a view (`bindViews`), and is not described to the model.
const COMMON_PROPS = new Set(['id', 'component', 'weight', 'view', 'hiddenText']);
/** The path of the data a `view` of a generated component works on. */
export const VIEWED_PATH = '/specs';
// UAX #31 identifier, as the A2UI specification requires for component ids.
const ID_PATTERN = /^[\p{ID_Start}_][\p{ID_Continue}]*$/u;

function isObject(value: unknown): value is Record<string, Json> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The problems of the optional `view` of a component (filter, sort, limit of the specs it lists), checked with the
 * validator of the customizations: an unknown field or operator is a problem. A component without a view has none.
 */
function viewProblems(component: Component): string[] {
  if (component.view === undefined) return [];
  const { children } = component;
  if (!isObject(children) || children.path !== VIEWED_PATH) return [`"${component.id}": a view works on a component whose children are {"path": "${VIEWED_PATH}", "componentId"}`];
  return validateView(component.view, FIELDS.spec).map((problem) => `"${component.id}": view: ${problem}`);
}

/**
 * The problems of the properties of an `HtmlFrame`: `source` is literal, so that changing workspace text never becomes
 * code, and both it and a literal `data` are within their limits.
 */
function frameProblems(component: Component): string[] {
  if (component.component !== 'HtmlFrame') return [];
  const { source, height, data } = component;
  const problems: string[] = [];
  if (source !== undefined && typeof source !== 'string') problems.push(`"${component.id}": the source of a free HTML page must be literal text`);
  else if (typeof source === 'string' && sourceTooLarge(source)) problems.push(`"${component.id}": the source of the free HTML page is larger than 200 KB`);
  if (height !== undefined && !(typeof height === 'number' && Number.isFinite(height) && height > 0)) problems.push(`"${component.id}": the height of a free HTML page must be a number of pixels above 0`);
  if (data !== undefined && dataTooLarge(data)) problems.push(`"${component.id}": the data of the free HTML page is larger than 200 KB`);
  return problems;
}

/** Ids of the components that `component` refers to. */
function references(component: Component, spec: ComponentSpec): string[] {
  const ids: string[] = [];
  for (const prop of spec.childProps ?? []) {
    const value = component[prop];
    if (typeof value === 'string') ids.push(value);
  }
  for (const prop of spec.childListProps ?? []) {
    const value = component[prop];
    if (Array.isArray(value)) ids.push(...value.filter((id): id is string => typeof id === 'string'));
    else if (isObject(value) && typeof value.componentId === 'string') ids.push(value.componentId);
  }
  if (component.component === 'Tabs' && Array.isArray(component.tabs)) {
    for (const tab of component.tabs) if (isObject(tab) && typeof tab.child === 'string') ids.push(tab.child);
  }
  return ids;
}

/**
 * Checks a flat component list against the catalog. Returns the problems found; an
 * empty list means the components are safe to send to the renderer.
 */
export function validateComponents(input: unknown, options: { requireRoot?: boolean } = {}): string[] {
  if (!Array.isArray(input) || input.length === 0) return ['components must be a non-empty array'];
  const errors: string[] = [];
  const byId = new Map<string, Component>();
  for (const raw of input) {
    if (!isObject(raw) || typeof raw.id !== 'string' || typeof raw.component !== 'string') {
      errors.push('every component needs a string `id` and a string `component`');
      continue;
    }
    const component = raw as Component;
    if (!ID_PATTERN.test(component.id)) errors.push(`invalid id "${component.id}" (letters, digits and _ only)`);
    if (byId.has(component.id)) errors.push(`duplicate id "${component.id}"`);
    byId.set(component.id, component);
    const spec = COMPONENTS[component.component];
    if (!spec) {
      errors.push(`"${component.id}": unknown component "${component.component}"`);
      continue;
    }
    for (const prop of spec.required) {
      if (component[prop] === undefined) errors.push(`"${component.id}": ${component.component} requires \`${prop}\``);
    }
    for (const prop of Object.keys(component)) {
      if (COMMON_PROPS.has(prop) || prop.startsWith('@')) continue;
      if (!spec.required.includes(prop) && !spec.optional.includes(prop)) {
        errors.push(`"${component.id}": ${component.component} has no property \`${prop}\``);
      }
    }
    errors.push(...viewProblems(component), ...frameProblems(component));
    for (const [prop, allowed] of Object.entries(spec.enums ?? {})) {
      const value = component[prop];
      if (typeof value === 'string' && !allowed.includes(value)) {
        errors.push(`"${component.id}": ${prop} must be one of ${allowed.join(', ')}`);
      }
    }
  }
  for (const component of byId.values()) {
    const spec = COMPONENTS[component.component];
    if (!spec) continue;
    for (const id of references(component, spec)) {
      if (!byId.has(id)) errors.push(`"${component.id}" refers to missing component "${id}"`);
    }
  }
  if (options.requireRoot && !byId.has('root')) errors.push('one component must have the id "root"');
  return errors;
}

/** The catalog document served to renderers and described to the language model. */
export function catalogDocument(): Json {
  const components: Record<string, Json> = {};
  for (const [name, spec] of Object.entries(COMPONENTS)) {
    components[name] = {
      description: spec.description,
      required: spec.required,
      optional: spec.optional,
      ...(spec.enums ? { enums: spec.enums } : {}),
    };
  }
  return {
    catalogId: CATALOG_ID,
    protocolVersion: '1.0',
    title: 'agent-mut catalog',
    description: 'A subset of the A2UI basic catalog plus kanban components.',
    components,
  };
}

/** Compact catalog description for a language model that has to write components. */
export function catalogInstructions(): string {
  const lines = Object.entries(COMPONENTS).map(([name, spec]) => {
    const props = [...spec.required.map((p) => `${p}*`), ...spec.optional].join(', ');
    const enums = Object.entries(spec.enums ?? {})
      .map(([prop, values]) => `${prop}: ${values.join('|')}`)
      .join('; ');
    return `- ${name}(${props}) - ${spec.description}${enums ? ` [${enums}]` : ''}`;
  });
  return [
    'A2UI v1.0 components are a flat JSON array. Each item is {"id": "...", "component": "<Name>", ...properties}.',
    'Ids use letters, digits and underscores only. Exactly one component has the id "root".',
    'Containers refer to children by id: "children": ["a", "b"] or a template {"path": "/list", "componentId": "item"}; Card, Button and KanbanCard use "child": "<id>".',
    'A value is a literal, or a data binding {"@path": "/json/pointer"}. Inside a template, a path without a leading slash is relative to the current item.',
    'Any component may carry "weight": <number> to grow inside a Row or Column.',
    'Components (* = required):',
    ...lines,
  ].join('\n');
}
