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

// --- What an action wrote -------------------------------------------------------

/** A field of a column's form as the server writes it. */
const COLUMN_WRITES = {
  title: (title) => ['title', title.trim()],
  agent: (agent) => ['agent', agent === 'none' ? '' : agent],
  critics: (critics) => ['critics', critics],
  rounds: (rounds) => ['criticRounds', rounds.trim() === '' ? null : Number(rounds)],
  wip: (wip) => ['wipLimit', wip === '' ? null : Number(wip)],
  closes: (closes) => ['closes', closes],
};

/** The columns that were typed against, with what the action sent and did to them. */
function writtenColumns({ base, sent = {}, op }, current) {
  const list = base.map((column) => {
    const written = Object.fromEntries(Object.entries(sent[column.id] ?? {}).map(([field, value]) => COLUMN_WRITES[field](value)));
    // A column without an agent has no critics and no critic rounds.
    return { ...column, ...written, ...(written.agent === '' ? { critics: [], criticRounds: null } : {}) };
  });
  if (op.move) {
    const from = list.findIndex((column) => column.id === op.move.id);
    const to = from + op.move.step;
    if (from >= 0 && to >= 0 && to < list.length) list.splice(to, 0, ...list.splice(from, 1));
  }
  // The id of an added column is the server's.
  const added = op.add === undefined ? [] : (current?.base ?? []).filter((column) => column.title === op.add && !base.some((one) => one.id === column.id));
  return [...list.filter((column) => column.id !== op.remove), ...added];
}

/** A text as the server tidies it before it writes it. */
const tidy = (slot, value) => {
  if (typeof value !== 'string') return value;
  if (slot !== 'flow:checks') return value.trim();
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join('\n');
};

/**
 * What is saved right after the successful `action`: what it was typed against, with what it sent. Never simply what is
 * read afterwards, which may already hold a change from outside.
 */
function written(slot, action, current) {
  const { base, sent } = action;
  if (slot === 'flow:columns') return writtenColumns(action, current);
  if (!sent) return base;
  if (slot === 'flow:rules') {
    const ids = Object.keys({ ...base, ...sent });
    return rulesBase(ids.map((id) => ({ id, restrict: false, targets: [], criteria: false, ...base[id], ...sent[id] })));
  }
  return Object.fromEntries(
    Object.keys(base ?? current?.base ?? {}).map((key) => {
      // An empty time limit keeps the one that was saved.
      if (slot === 'flow:checks' && key === 'timeoutSeconds' && sent[key] === '') return [key, base[key]];
      const now = current?.base?.[key];
      return [key, now !== undefined && same(tidy(slot, now), tidy(slot, sent[key]), key) ? now : sent[key]];
    }),
  );
}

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
  /** The actions of this window that send a draft: slot -> { startId, at, sent, base, op, done }. */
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

  /**
   * Takes out of the drafted `field` of each column what `keep(item)` does not hold: nothing on screen could take it out,
   * and every save that sends it is refused. A field that is then what `before(base, id)` says it was typed against is no
   * edit any more. Answers whether anything changed.
   */
  function without(slot, field, keep, before) {
    const entry = held[slot];
    if (!entry) return false;
    let changed = false;
    for (const [id, edits] of Object.entries(entry.value)) {
      const kept = edits[field]?.filter(keep);
      if (kept === undefined || kept.length === edits[field].length) continue;
      changed = true;
      edits[field] = kept;
      if (!busy(slot) && same(kept, before(entry.base, id), field)) delete edits[field];
      if (isEmpty(edits)) delete entry.value[id];
    }
    if (!changed) return false;
    if (isEmpty(entry.value)) delete held[slot];
    save();
    return true;
  }
  const dropCritics = (keep) => without('flow:columns', 'critics', keep, (base, id) => base?.find((column) => column.id === id)?.critics);
  const dropTargets = (keep) => without('flow:rules', 'targets', keep, (base, id) => base?.[id]?.targets ?? []);
  /**
   * Takes out the drafted agent of each column that `keep(name)` does not hold, and with it the drafted critics and
   * rounds of a column that was typed against without an agent: a column without one cannot have them.
   */
  function dropAgents(keep) {
    const entry = held['flow:columns'];
    if (!entry) return false;
    let changed = false;
    for (const [id, edits] of Object.entries(entry.value)) {
      if (edits.agent === undefined || edits.agent === 'none' || keep(edits.agent)) continue;
      changed = true;
      delete edits.agent;
      if (!entry.base?.find((column) => column.id === id)?.agent) {
        delete edits.critics;
        delete edits.rounds;
      }
      if (isEmpty(edits)) delete entry.value[id];
    }
    if (!changed) return false;
    if (isEmpty(entry.value)) delete held['flow:columns'];
    save();
    return true;
  }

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
    /**
     * An action sends what the draft holds now, typed against `base`. `op` is what it does besides: `{ add: title }`,
     * `{ remove: id }` or `{ move: { id, step } }` of a column, `{ copy: true }` when it writes another item.
     */
    send(slot, { base = held[slot]?.base, op = {} } = {}) {
      pending.set(slot, { startId: startId(), at: now(), sent: structuredClone(held[slot]?.value), base: structuredClone(base), op, done: false });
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
          // A base that is another one by now is of what was typed after the save was read; it stays.
          else if (!action.op.copy && action.base !== undefined && same(entry.base, action.base)) entry.base = written(slot, action, current);
          save();
        }
        return true;
      }
      if (busy(slot) || !entry || !matches(slot, entry.value, current)) return false;
      drop(slot);
      return true;
    },

    /**
     * What is saved was read: the drafted agents that do not exist any more, the drafted critics that are no critics
     * any more, and the drafted targets that are no columns any more, go. Answers whether anything changed.
     */
    keepExisting({ agents, critics, columns }) {
      const gone = [dropAgents((name) => agents.includes(name)), dropCritics((name) => critics.includes(name)), dropTargets((id) => columns.includes(id))];
      return gone.includes(true);
    },

    // What actions of this window rewrite of what a draft was typed against. The same is done to the base, which is
    // never replaced by what is saved, so that a change from outside still shows.

    /** `agent.save` without the critic role: no draft picks it as a critic any more. */
    unmarkedCritic(name) {
      dropCritics((critic) => critic !== name);
    },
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
      // It may be drafted as a critic of a column that does not use it yet.
      dropCritics((critic) => critic !== name);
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
