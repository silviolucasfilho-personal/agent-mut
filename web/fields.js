// Which typed, unsaved values a redraw keeps, kept free of DOM globals so it can be tested (as web/look.js is for
// styles). web/renderer.js tells it what the page holds and writes what it answers into the data model.
//
// A record holds, by field key: `drawn` (the server's value at the last normal render), `shown` (what the last render
// of any kind put in the field) and `typed` (the person's value, when there is one). Nothing here changes its input.

import { deepEqual, getPointer } from './redraw.js';

const INPUTS = new Set(['TextField', 'CheckBox', 'ChoicePicker']);
/** The banner of a Customize preview: a screen that shows one is temporary, and drops no field. */
const PREVIEW_BANNER = /^sys_.*_customize_banner$/;
/** As the renderer: components that nest deeper are not drawn. */
const MAX_DEPTH = 40;
/**
 * Actions that write or reset a form without being sent all its values: what they write wins over what was typed in it.
 * The server often writes the value it drew last (Clear filters), so a redraw alone cannot tell. A test walks the
 * action registry, so that a new action is classified here or there.
 */
export const FILLS = {
  'agent.edit': ['/agentDraft'],
  'agent.draft': ['/agentDraft'],
  // Also the Copy into button of a prompt, which sends another form and empties this one.
  'agent.save': ['/agentDraft'],
  'steps.clear': ['/stepsFilter'],
  'steps.focus': ['/stepsFilter'],
  'chat.saveScreen': ['/saveName'],
  'chat.keep': ['/saveName'],
};
/** Fields that an action reads and does not submit: the request of a preview stays for Try again, as do the Spec panel's edits. */
const KEEPS = { 'screens.preview': ['/customize/request'], 'spec.keepMine': ['/spec/title', '/spec/body'] };

const absolute = (pointer, scope) => (pointer.startsWith('/') ? pointer : `${scope}/${pointer}`);

/** A value as the field shows it. */
export function fieldValue(kind, value) {
  if (kind === 'CheckBox') return value === true;
  if (kind === 'ChoicePicker') return Array.isArray(value) ? value.map(String) : [];
  return value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/**
 * The bound fields that a screen draws, from its components and data only, and whether it shows a Customize preview.
 * A key is made of the screen, the component and the ids of the rows around it, never of a position or a label.
 * `at` is `<component id>|<data scope>`, as the renderer names a component it draws; `pointer` is where its value is
 * in the data; `tab` the top component of the tab it is in. `activeTab(at)` is the open tab of a `Tabs`.
 */
export function listFields(components, data, surfaceId, activeTab = () => 0) {
  const fields = [];
  const keys = new Set();
  let preview = false;
  const unique = (wanted) => {
    let key = wanted;
    for (let count = 2; keys.has(key); count++) key = `${wanted}#${count}`;
    keys.add(key);
    return key;
  };
  const walk = (id, scope, rows, tab, depth) => {
    const component = components.get(id);
    if (!component || depth > MAX_DEPTH) return;
    if (PREVIEW_BANNER.test(id)) preview = true;
    const path = component.value?.['@path'];
    if (INPUTS.has(component.component) && typeof path === 'string') {
      const pointer = absolute(path, scope);
      fields.push({
        key: unique([surfaceId, id, ...rows].join('|')),
        at: `${id}|${scope}`,
        pointer,
        kind: component.component,
        value: fieldValue(component.component, getPointer(data, pointer)),
        tab,
      });
    }
    const { children, child, tabs } = component;
    if (Array.isArray(children)) {
      for (const one of children) walk(one, scope, rows, tab, depth + 1);
    } else if (typeof children?.path === 'string') {
      const base = absolute(children.path, scope);
      const items = getPointer(data, base);
      if (Array.isArray(items)) {
        const order = typeof children.order === 'string' ? getPointer(data, absolute(children.order, scope)) : undefined;
        const indexes = Array.isArray(order) ? order.filter((index) => Number.isInteger(index) && index >= 0 && index < items.length) : [...items.keys()];
        for (const index of indexes) {
          const item = items[index];
          walk(children.componentId, `${base}/${index}`, [...rows, String(item?.id ?? item?.name ?? item?.message ?? index)], tab, depth + 1);
        }
      }
    }
    if (typeof child === 'string') walk(child, scope, rows, tab, depth + 1);
    if (component.component === 'Tabs' && Array.isArray(tabs) && tabs.length > 0) {
      const open = tabs[Math.min(activeTab(`${id}|${scope}`), tabs.length - 1)];
      walk(open.child, scope, rows, open.child, depth + 1);
    }
  };
  walk('root', '', [], undefined, 0);
  return { fields, preview };
}

/**
 * The record after what the page holds now (`current`, by key). A value that differs from the one shown is the
 * person's: it is typed, or no longer is when it equals the drawn one.
 */
export function readPage(record, current) {
  const next = { ...record };
  for (const [key, value] of Object.entries(current)) {
    const held = record[key];
    if (!held || deepEqual(value, held.shown)) continue;
    const { typed: _typed, ...rest } = held;
    next[key] = deepEqual(value, held.drawn) ? { ...rest, shown: value } : { ...rest, shown: value, typed: value };
  }
  return next;
}

/**
 * The value each field of the new render (`fields`, with the server's values) shows, and the updated record. A typed
 * value stays unless the server's value changed since the last drawn one. A temporary render (a Customize preview)
 * drops no field and replaces no drawn value; a normal one drops the fields that are not there.
 */
export function merge(record, current, fields, { temporary = false } = {}) {
  const read = readPage(record, current);
  const next = temporary ? { ...read } : {};
  const values = {};
  for (const { key, value, pointer, tab } of fields) {
    const held = read[key];
    const where = { pointer, ...(tab === undefined ? {} : { tab }) };
    const typed = held?.typed !== undefined && !deepEqual(held.typed, value) ? { typed: held.typed } : {};
    const same = !held || deepEqual(value, held.drawn);
    if (temporary) {
      const drawn = held ? held.drawn : value;
      const shown = same && held?.typed !== undefined ? held.typed : value;
      next[key] = { ...held, ...where, drawn, shown };
      values[key] = shown;
    } else {
      const kept = same ? typed : {};
      const shown = kept.typed ?? value;
      next[key] = { ...where, drawn: value, shown, ...kept };
      values[key] = shown;
    }
  }
  return { values, record: next };
}

/**
 * Drops the typed value of the fields `keys` (submitted ones, or those of a cancelled request) and answers the drawn
 * value that each of them shows again.
 */
export function forget(record, keys) {
  const next = { ...record };
  const values = {};
  for (const key of keys) {
    const held = record[key];
    if (!held) continue;
    const { typed: _typed, ...rest } = held;
    next[key] = { ...rest, shown: held.drawn };
    values[key] = held.drawn;
  }
  return { values, record: next };
}

/** The record without the fields of the other tabs: leaving a tab discards what was typed in it. */
export const leaveTab = (record, tab) => Object.fromEntries(Object.entries(record).filter(([, held]) => held.tab === undefined || held.tab === tab));

/** Whether writing the data at `path` writes the value at `pointer`. */
const covers = (path, pointer) => path === '/' || path === '' || pointer === path || pointer.startsWith(`${path}/`);

/** The data pointers that an action sends (the bindings in its context), and those of the form it writes. */
export function submittedPaths(action, scope) {
  const paths = [...(FILLS[action?.event?.name] ?? [])];
  const walk = (value) => {
    if (value === null || typeof value !== 'object') return;
    if (typeof value['@path'] === 'string') paths.push(absolute(value['@path'], scope));
    else for (const one of Object.values(value)) walk(one);
  };
  walk(action?.event?.context);
  return paths;
}

/** The typed values that an action submits, by key. They are forgotten only when the server says it was applied. */
export function sentValues(record, action, scope) {
  const paths = submittedPaths(action, scope);
  const keeps = KEEPS[action?.event?.name] ?? [];
  const sent = Object.entries(record).filter(([, held]) => held.typed !== undefined && !keeps.includes(held.pointer) && paths.some((path) => covers(path, held.pointer)));
  return Object.fromEntries(sent.map(([key, held]) => [key, held.typed]));
}

/** `forget` for the fields of an applied action that still hold what was sent: what was typed since then stays. */
export const forgetSent = (record, sent) =>
  forget(
    record,
    Object.keys(sent).filter((key) => deepEqual(record[key]?.typed, sent[key])),
  );

/**
 * The server's copy of `/spec` after `next` arrived, when the page kept a typed title or text over it (see
 * `keepTyped` in redraw.js): those keep what was loaded, so that the typed ones are still newer than the server's.
 */
export function keptSpec(held, next) {
  return { ...next, title: held?.title, body: held?.body, loaded: held?.loaded };
}
