// The Agents tab: the list, and the form to build an agent or edit one. Which form is open is the window's own; what is typed or picked in it is a draft until it is saved (see
// drafts.js). The New agent form only creates, and so does an editor under another name, which makes a copy: a name
// that is taken is refused.

import { READ_FAILED, READ_LOST } from './board-reads.js';
import { conflictNote, hiddenNote } from './draft-note.js';
import { DELETED, agentForm } from './drafts.js';
import { deepEqual } from './redraw.js';
import { createTab } from './tab.js';

const NEW_AGENT = 'newAgent';
const slotOf = (name) => (name ? `agent:${name}` : NEW_AGENT);
const EMPTY = { name: '', description: '', instructions: '', tools: [], critic: false, harness: ['claude'], model: '' };

/** The tools an agent can be granted, in the order of the picker; the label of `traces` comes with the area. */
const TOOL_OPTIONS = [
  { label: 'Read the repository', value: 'read' },
  { label: 'Change files on a branch', value: 'edit' },
  { label: "Have agent-mut run the project's checks before it publishes", value: 'run' },
  { label: 'Push the branch and open a pull request', value: 'publish' },
  { label: "Review the spec's pull request", value: 'review' },
  { label: 'Merge a pull request it approved', value: 'merge' },
];

/** The status line of a successful `agent.draft` (src/agents/actions/agents.ts): not true when the draft cannot be read. */
const DRAFT_IN_FORM = 'The draft is in the form. Review it, then save the agent.';
/** Stands in the place of it while the draft has a hidden text. */
const DRAFT_HIDDEN = 'The draft cannot be saved yet: part of its text is hidden. Draft it again so that nothing in it is hidden.';

const savedOf = (agent) => {
  if (!agent) return null;
  const form = agentForm(agent);
  return { base: form, fields: form };
};

/**
 * `agentDraft()` reads the `agents` area and answers `{ status, body }`; `report(place, text)` shows a failure;
 * `withhold(line, instead)` keeps `line` out of the status line ('' for none) and shows `instead` for it.
 */
export function createAgents({ drafts, agentDraft, report, withhold, ...deps }) {
  const { el, view } = deps;
  /**
   * By slot, a draft of the model of which a text is hidden: `{ form, hidden }`. It is shown read-only and never kept in
   * the drafts, so that what stands for the hidden text is not saved.
   */
  const unsavable = new Map();
  /** The name of the agent whose editor is open; '' for the New agent form. */
  const opened = () => view.part('agents').open ?? '';

  /** The slot of the draft of the model that was read last, and whether DRAFT_IN_FORM is not true of it. */
  let lastDrafted;
  let unclaimed = false;
  /** Keeps the status line from asking to save a draft that cannot be saved, or that is not there. */
  function explain() {
    if (unsavable.has(slotOf(opened())) || unsavable.has(lastDrafted)) withhold(DRAFT_IN_FORM, DRAFT_HIDDEN);
    else withhold(unclaimed ? DRAFT_IN_FORM : '');
  }

  /** What the form of `slot` holds: what is saved, or for a new agent nothing, under the draft. */
  const formOf = (slot, saved) => ({ ...(slot === NEW_AGENT ? EMPTY : saved?.fields), ...drafts.get(slot)?.value });

  /**
   * Keeps `next` as the draft of `slot`; a form that is back to what is saved is no draft, unless a save is on its way:
   * what is saved is then about to change.
   */
  function keep(slot, saved, next) {
    // The name of the agent that is edited is no change of it.
    if (slot !== NEW_AGENT && slot === slotOf(next.name)) delete next.name;
    const untouched = slot === NEW_AGENT ? deepEqual(next, EMPTY) : saved !== null && deepEqual(next, saved.fields);
    if (untouched && !drafts.busy(slot)) drafts.drop(slot);
    else drafts.edit(slot, slot === NEW_AGENT ? undefined : (saved?.base ?? null), next);
  }

  function save(name, saved) {
    const slot = slotOf(name);
    if (drafts.busy(slot)) return;
    const entry = drafts.get(slot);
    const form = formOf(slot, saved);
    // Another name, as the server reads it, saves a copy; the agent that was opened stays as it is.
    const copy = name !== '' && form.name !== undefined && form.name.trim().toLowerCase().replace(/[\s_]+/g, '-') !== name;
    const context = name && !copy ? { ...form, name, base: entry ? entry.base : saved.base } : { ...form, createOnly: true };
    const sent = structuredClone(entry?.value);
    drafts.send(slot, { base: context.base, op: { copy } });
    tab.act(
      'agents_save',
      name,
      'agent.save',
      context,
      () => {
        if (name && !copy && form.critic === false) drafts.unmarkedCritic(name);
        // What was typed since the press stays; else the form is empty again.
        if (!deepEqual(drafts.get(slot)?.value, sent)) return;
        drafts.drop(slot);
        if (opened() === name) view.setPart('agents', { open: '' });
      },
      (done) => {
        drafts.answered(slot, done);
        tab.repaint();
      },
    );
  }

  /** "Draft with the model" fills the form it was pressed in. */
  function draftWithModel(name, saved) {
    const slot = slotOf(name);
    const { name: typed = name, description } = formOf(slot, saved);
    tab.act('agents_draft', name, 'agent.draft', { name: name || typed, description }, async () => {
      /** Nothing of the draft came into the form. */
      const unclaim = () => {
        lastDrafted = undefined;
        unclaimed = true;
        explain();
      };
      const unread = (message) => {
        unclaim();
        report(`app|agents_draft|${name}`, message);
      };
      let answer;
      try {
        answer = await agentDraft();
      } catch {
        return unread(READ_LOST);
      }
      if (answer.status === 409) {
        unclaim();
        return deps.stale();
      }
      const drafted = answer.status === 200 ? answer.body?.draft : undefined;
      if (!drafted) return unread(READ_FAILED);
      const filled = { description: drafted.description, instructions: drafted.instructions, tools: [], harness: drafted.harness, model: drafted.model };
      const next = slot === NEW_AGENT ? { ...EMPTY, ...filled, name: drafted.name } : { ...formOf(slot, saved), ...filled };
      // The name of an agent that is edited is not taken from the draft.
      const hidden = { ...drafted.hidden, ...(slot === NEW_AGENT ? {} : { name: false }) };
      lastDrafted = slot;
      // Also once a hidden draft is discarded, nothing of it is left to save.
      unclaimed = Object.values(hidden).includes(true);
      if (unclaimed) unsavable.set(slot, { form: structuredClone(next), hidden });
      else {
        unsavable.delete(slot);
        keep(slot, saved, structuredClone(next));
      }
      explain();
      tab.repaint();
    });
  }

  /**
   * Opens the editor of `name`, or the New agent form for ''. A draft that cannot be saved goes with the form that
   * shows it; one that came for another form, after that was left, stays until it has been shown.
   */
  function open(name) {
    unsavable.delete(slotOf(opened()));
    tab.changed({ open: name });
  }

  function remove(name) {
    const slot = slotOf(name);
    if (drafts.busy(slot)) return;
    // Until the answer, the agent that is gone is no deletion from outside.
    drafts.send(slot);
    tab.act(
      'agents_delete',
      name,
      'agent.delete',
      { name },
      () => {
        unsavable.delete(slot);
        drafts.deletedAgent(name);
        if (opened() === name) view.setPart('agents', { open: '' });
      },
      (done) => {
        drafts.answered(slot, done);
        tab.repaint();
      },
    );
  }

  function list(data, ui) {
    const rows = data.agents.map((agent) => {
      const about = ui.column(ui.text(agent.name, 'h4'), ui.text(agent.description || 'No description.'), ui.text(agent.source, 'caption'));
      about.style.flex = '1 1 0';
      about.style.minWidth = '0';
      const tone = agent.tools.includes('publish') || agent.tools.includes('merge') ? 'warn' : agent.tools.length > 0 ? 'busy' : '';
      return ui.card(
        ui.row(
          'center',
          about,
          // `off` is only there for an agent that is switched off.
          ...(agent.off ? [ui.badge('switched off', 'warn')] : []),
          ui.badge(agent.harnessNames),
          ui.badge(agent.tools.length > 0 ? `tools: ${agent.tools.join(', ')}` : 'no tools', tone),
          ui.badge(agent.state, agent.tone),
          ui.button('agents_edit', 'Edit', () => open(agent.name), { variant: 'borderless', item: agent.name }),
          ui.button('agents_delete', 'Delete', () => remove(agent.name), { variant: 'borderless', item: agent.name }),
        ),
      );
    });
    // The drafts of agents that are gone, so that what was typed can be found again.
    const gone = drafts
      .slots('agent:')
      .filter((slot) => !drafts.busy(slot))
      .map((slot) => slot.slice('agent:'.length))
      .filter((name) => !data.agents.some((agent) => agent.name === name))
      .map((name) =>
        ui.card(
          ui.row(
            'center',
            ui.text(name, 'h4'),
            ...(drafts.get(slotOf(name)).base === null ? [] : [ui.plain(DELETED, 'caption')]),
            ui.button('agents_edit', 'Edit', () => open(name), { variant: 'borderless', item: name }),
          ),
        ),
      );
    return [...rows, ...gone];
  }

  function editor(data, ui) {
    // Which form is shown, and which drafts are left, may have changed.
    explain();
    const name = opened();
    const slot = slotOf(name);
    const agent = data.agents.find((one) => one.name === name);
    const saved = savedOf(agent);
    const drafted = unsavable.get(slot);
    const form = drafted?.form ?? formOf(slot, saved);
    // A deletion of this window's own, not yet answered.
    if (name && !agent && !drafts.get(slot)) return [];
    const stored = agent?.hidden ?? {};
    // The draft and the save hold every field, so while a text is hidden no field is typed in or picked.
    const storedLocked = stored.description || stored.instructions || stored.model || false;
    const hidden = drafted?.hidden ?? stored;
    const locked = storedLocked || drafted !== undefined;
    const status = name ? drafts.status(slot, saved) : 'ok';

    const set = (field, value) => keep(slot, saved, { ...formOf(slot, saved), [field]: value });
    const pick = (field, value) => {
      set(field, value);
      tab.repaint();
    };
    const field = (id, key, options) => [
      ui.field(id, { ...options, value: form[key] ?? '', grow: 0, readOnly: locked || options.readOnly, input: (value) => set(key, value) }),
      ...(hidden[key] ? [hiddenNote(el)] : []),
    ];
    const harnesses = data.harnesses.map((harness) => ({
      label: harness.unavailable ? `${harness.name} (${harness.unavailable})` : harness.name,
      value: harness.id,
      disabled: harness.unavailable !== null,
    }));
    const noTools = form.harness.some((id) => data.harnesses.find((harness) => harness.id === id)?.tools === false);

    return [
      ui.field('agents_name', { label: 'Name', placeholder: 'e.g. test-designer', value: form.name ?? name, grow: 0, readOnly: locked, input: (value) => set('name', value) }),
      ...(hidden.name ? [hiddenNote(el)] : []),
      ...field('agents_description', 'description', { label: 'What it does' }),
      ...field('agents_instructions', 'instructions', { label: 'Instructions', variant: 'longText' }),
      ui.chips('agents_harness', 'Harness', harnesses, form.harness, (value) => pick('harness', [value]), { disabled: locked }),
      ...field('agents_model', 'model', { label: 'Model (optional, passed to the harness as it is)' }),
      ui.checkbox('agents_critic', 'Critic: criticizes the output of a step (it may only have the Read tool)', form.critic, (value) => pick('critic', value), { disabled: locked }),
      ui.chips(
        'agents_tools',
        'Tools (shared with the agent; none by default)',
        [...TOOL_OPTIONS, { label: data.tracesLabel, value: 'traces' }],
        form.tools,
        (value) => {
          // What is held now: a second press may come before the redraw.
          const { tools } = formOf(slot, saved);
          pick('tools', tools.includes(value) ? tools.filter((tool) => tool !== value) : [...tools, value]);
        },
        { disabled: locked || noTools },
      ),
      ui.text('Tools are for Claude Code, Google Antigravity and Anthropic API: on Pi an agent has no tools, so this picker is switched off.', 'caption'),
      ui.text(
        'Reading Langfuse traces gives the agent two read-only tools, list_traces and get_trace. Trace text holds spec text and model output that anybody may have written: grant it with care next to the tools that change files, publish or merge.',
        'caption',
      ),
      ui.text(
        'Without tools an agent only rewrites the spec. With tools it works in a separate checkout and never runs commands; agent-mut makes the commit, pushes only for an agent that may publish, and merges only for an agent that may merge.',
        'caption',
      ),
      ui.row(
        '',
        // Also with a draft that cannot be saved: another one takes its place.
        ui.button('agents_draft', 'Draft with the model', () => draftWithModel(name, saved), { item: name, disabled: storedLocked }),
        ui.button('agents_save', 'Save agent', () => save(name, saved), { variant: 'primary', item: name, disabled: locked || status === 'changed' || status === 'deleted' }),
        ...(name || drafted ? [ui.button('agents_new', 'New agent', () => open(''), { variant: 'borderless' })] : []),
        conflictNote(el, slot, status, {
          keep: () => {
            drafts.keepMine(slot, saved);
            tab.repaint();
          },
          theirs: () => {
            unsavable.delete(slot);
            drafts.drop(slot);
            if (!agent) view.setPart('agents', { open: '' });
            tab.repaint();
          },
        }),
      ),
    ];
  }

  const tab = createTab(deps, {
    name: 'agents',
    areas: ['agents'],
    url: () => '/api/areas/agents',
    arrived(data) {
      const names = new Set([...data.agents.map((agent) => agent.name), ...drafts.slots('agent:').map((slot) => slot.slice('agent:'.length))]);
      const changed = [
        ...[...names].map((name) => drafts.read(slotOf(name), savedOf(data.agents.find((agent) => agent.name === name)))),
        drafts.read(NEW_AGENT, null),
      ].includes(true);
      // An editor of an agent that is gone and has no draft gives way to the New agent form.
      const name = opened();
      if (!name || data.agents.some((agent) => agent.name === name) || drafts.get(slotOf(name)) || drafts.busy(slotOf(name))) return changed;
      view.setPart('agents', { open: '' });
      return true;
    },
    draw(data, ui) {
      return ui.column(
        ...(data.admin ? [] : [ui.text('Only an admin can change agents. You can still change the tools of an agent here; others apply a change you share only once an admin edits the issue of the agent.', 'caption')]),
        ...list(data, ui),
        el('hr', { class: 'divider' }),
        ui.text('Build an agent', 'h4'),
        ui.text('Describe what the agent should do and let the model draft its instructions, or write them yourself.', 'caption'),
        ...editor(data, ui),
      );
    },
  });
  return tab;
}
