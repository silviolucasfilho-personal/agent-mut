// What was typed or picked in the Flow and Agents tabs and not yet saved, kept free of DOM globals so it can be tested.
// A draft is kept in the sessionStorage of the window, under the project's name, so that it survives a redraw, a change
// from outside and a restart of the app, and each window and project keeps its own.
//
// A draft is kept by its slot: `flow:columns`, `flow:rules`, `flow:checks`, `flow:newColumn`, `agent:<name>` and
// `newAgent`. It holds `value`, what was typed, and `base`, the saved value it was typed against (none for something
// new; null once *Keep mine* accepted that the item is gone). For the columns and the rules, `value` holds the changed
// fields by column id; for the rest, the whole form.
//
// What is saved now is given as `{ base, fields }`: in the form that the server compares a base with
// (src/api/drafted.ts), and in the form that the drafted fields have. null when there is no such thing.

import { deepEqual } from './redraw.js';

export const DRAFTS_KEY = 'agent-mut.drafts';
export const CHANGED = 'Changed outside this window.';
export const DELETED = 'Deleted outside this window.';
export const HIDDEN = 'Part of this text is hidden, so it cannot be edited here.';
/** An action without an answer after this long no longer holds back the notes of its draft. */
const ANSWER_LIMIT = 60_000;

const BY_COLUMN = new Set(['flow:columns', 'flow:rules']);

/** Line breaks as a text area writes them, and sets without their order. */
function canonical(value, key) {
  if (typeof value === 'string') return value.replace(/\r\n?/g, '\n');
  if (Array.isArray(value)) return key === 'tools' || key === 'targets' ? [...value].sort() : value;
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, canonical(item, name)]));
}
const same = (a, b, key) => deepEqual(canonical(a, key), canonical(b, key));

/** `edits` by column id without those of which `drop(id, field, value)` says so, and without the columns left empty. */
function pruned(edits, drop) {
  const kept = Object.entries(edits).flatMap(([id, fields]) => {
    const rest = Object.entries(fields).filter(([field, value]) => !drop(id, field, value));
    return rest.length > 0 ? [[id, Object.fromEntries(rest)]] : [];
  });
  return Object.fromEntries(kept);
}
const isEmpty = (object) => Object.keys(object).length === 0;

// --- The forms of an area's answer --------------------------------------------

/** A column of the `flow` area as the server compares it. */
export const columnBase = ({ id, title, agent, wipLimit, closes, critics, criticRounds }) => ({ id, title, agent, wipLimit, closes, critics, criticRounds });

/** A column as its fields hold it. */
export const columnForm = (column) => ({
  title: column.title,
  agent: column.agent || 'none',
  critics: [...column.critics],
  rounds: String(column.criticRounds ?? ''),
  wip: column.wipLimit ? String(column.wipLimit) : '',
  closes: column.closes,
});

/** The rules of the rows of the `flow` area as the server compares them: without the columns that have none. */
export const rulesBase = (rows) =>
  Object.fromEntries(
    rows.filter((row) => row.restrict || row.criteria).map((row) => [row.id, { restrict: row.restrict, targets: row.restrict ? [...row.targets].sort() : [], criteria: row.criteria }]),
  );

/** An agent of the `agents` area as its editor holds it, which is also how the server compares it. */
export const agentForm = (agent) => ({
  description: agent.description,
  instructions: agent.instructions,
  tools: [...agent.tools],
  critic: agent.role === 'critic',
  harness: [agent.harness ?? 'claude'].flat(),
  model: agent.model,
});

// --- The drafts ----------------------------------------------------------------

/** `storage` as `projectStorage` of chat-input.js gives it; a blocked one keeps the drafts as long as the page. */
export function createDrafts(storage, { startId = () => '', now = () => Date.now() } = {}) {
  let held = {};
  try {
    held = JSON.parse(storage.getItem(DRAFTS_KEY)) ?? {};
  } catch {
    // Blocked or unreadable storage: no drafts.
  }
  const save = () => {
    try {
      storage.setItem(DRAFTS_KEY, JSON.stringify(held));
    } catch {
      // Then the drafts last as long as the page.
    }
  };
  /** The actions of this window that send a draft: slot -> { startId, at, sent, done }. */
  const pending = new Map();

  /** Whether an action of this window that sends the slot's draft has not been answered and read back. */
  const busy = (slot) => {
    const action = pending.get(slot);
    return action !== undefined && (action.done || (action.startId === startId() && now() - action.at < ANSWER_LIMIT));
  };
  const get = (slot) => held[slot];
  const drop = (slot) => {
    if (!(slot in held)) return;
    delete held[slot];
    save();
  };
  /** Whether the draft holds nothing that is not saved. */
  const matches = (slot, value, current) => {
    if (current === null) return false;
    if (!BY_COLUMN.has(slot)) return same(value, current.fields);
    return Object.entries(value).every(([id, edits]) => current.fields[id] !== undefined && Object.entries(edits).every(([field, item]) => same(item, current.fields[id][field], field)));
  };

  return {
    get,
    drop,
    busy,
    slots: (prefix) => Object.keys(held).filter((slot) => slot.startsWith(prefix)),
    /** Keeps `value`; the base is the one of the first edit. */
    edit(slot, base, value) {
      held[slot] = { value, base: held[slot] ? held[slot].base : base };
      save();
    },
    /**
     * `none`: nothing to keep apart from what is saved; `ok`: a draft that may be saved; `changed` and `deleted`: what
     * it was typed against is another value now, or gone.
     */
    status(slot, current) {
      const entry = held[slot];
      if (!entry || matches(slot, entry.value, current)) return 'none';
      if (busy(slot) || entry.base === undefined) return 'ok';
      if (current === null) return entry.base === null ? 'ok' : 'deleted';
      return same(current.base, entry.base) ? 'ok' : 'changed';
    },
    /** *Keep mine*: the draft stays, and what is saved now is what it was typed against. */
    keepMine(slot, current) {
      const entry = held[slot];
      if (!entry) return;
      entry.base = current === null ? null : current.base;
      // A column that is gone is not made again.
      if (current !== null && BY_COLUMN.has(slot)) entry.value = pruned(entry.value, (id) => current.fields[id] === undefined);
      if (BY_COLUMN.has(slot) && isEmpty(entry.value)) delete held[slot];
      save();
    },
    /** An action sends what the draft holds now. */
    send(slot) {
      pending.set(slot, { startId: startId(), at: now(), sent: structuredClone(held[slot]?.value), done: false });
    },
    /** The action of `send` was answered. A refused one keeps the draft. */
    answered(slot, applied) {
      const action = pending.get(slot);
      if (!action) return;
      if (applied) action.done = true;
      else pending.delete(slot);
    },
    /**
     * What is saved was read again. After a successful action, what it sent is no longer a draft; what was typed since
     * stays. A draft that equals what is saved is dropped. Answers whether anything changed.
     */
    read(slot, current) {
      const action = pending.get(slot);
      const entry = held[slot];
      if (action?.done) {
        pending.delete(slot);
        if (entry) {
          if (BY_COLUMN.has(slot)) entry.value = pruned(entry.value, (id, field, item) => action.sent?.[id]?.[field] !== undefined && same(item, action.sent[id][field], field));
          if (BY_COLUMN.has(slot) ? isEmpty(entry.value) : same(entry.value, action.sent)) delete held[slot];
          else entry.base = current?.base;
          save();
        }
        return true;
      }
      if (busy(slot) || !entry || !matches(slot, entry.value, current)) return false;
      drop(slot);
      return true;
    },

    // What actions of this window rewrite of what a draft was typed against. The same is done to the base, which is
    // never replaced by what is saved, so that a change from outside still shows.

    /** `agent.delete`: its columns lose it, and with it their critics and critic rounds. Its own draft goes. */
    deletedAgent(name) {
      delete held[`agent:${name}`];
      const columns = held['flow:columns'];
      if (columns?.base) {
        const had = new Set(columns.base.filter((column) => column.agent === name).map((column) => column.id));
        columns.base = columns.base.map((column) => (had.has(column.id) ? { ...column, agent: '', critics: [], criticRounds: null } : column));
        columns.value = pruned(columns.value, (id, field) => {
          const picked = columns.value[id].agent;
          const lost = picked === name || (had.has(id) && picked === undefined);
          return (field === 'agent' && picked === name) || (lost && (field === 'critics' || field === 'rounds'));
        });
        if (isEmpty(columns.value)) delete held['flow:columns'];
      }
      save();
    },
    /** `flow.remove`: the rules lose the column, also as a target. */
    removedColumn(removed) {
      const rules = held['flow:rules'];
      if (!rules) return;
      const without = (rule) => (rule.targets ? { ...rule, targets: rule.targets.filter((target) => target !== removed) } : rule);
      if (rules.base) rules.base = Object.fromEntries(Object.entries(rules.base).flatMap(([id, rule]) => (id === removed ? [] : [[id, without(rule)]])));
      rules.value = Object.fromEntries(Object.entries(rules.value).flatMap(([id, rule]) => (id === removed ? [] : [[id, without(rule)]])));
      if (isEmpty(rules.value)) delete held['flow:rules'];
      save();
    },
  };
}
