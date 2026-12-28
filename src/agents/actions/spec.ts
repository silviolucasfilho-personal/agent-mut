// The built-in agent that owns the specs: it creates, edits, moves, archives and restores them,
// records a person's answers, and applies the rules of the flow when a spec changes.

import { answerFields, checkBase, checkHidden, specFields } from '../../api/drafted.ts';
import { conflictRefusal, markOlderSave, rawTextHash } from '../../core/conflict.ts';
import { refusalError, refusedRequest } from '../../core/failures.ts';
import { cutText } from '../../core/local-paths.ts';
import { Refusal } from '../../core/refusal.ts';
import type { Text } from '../../core/conflict.ts';
import { DONE_MODES } from '../../core/doneFilter.ts';
import { checkMove } from '../../core/flow.ts';
import { questionsToAnswer } from '../../core/questions.ts';
import type { HumanQuestion } from '../../core/questions.ts';
import { dependencyEntries, dependencyTarget } from '../../core/select.ts';
import type { Spec, Store } from '../../core/store.ts';
import type { JsonObject } from '../../a2ui/protocol.ts';
import { githubText } from '../../github/failure.ts';
import { isGitHubError } from '../../github/gh.ts';
import type { GitHub } from '../../github/gh.ts';
import { replacesDamaged } from '../../github/block-merge.ts';
import { dropTrailingBlock } from '../../github/spec-block.ts';
import { keepMine, syncOnce, takeTheirs } from '../../github/sync.ts';
import { byHand } from '../claimed.ts';
import { ANSWER_SURFACE, ARCHIVE_SURFACE, PANEL_NOT_OPEN } from '../dashboard.ts';
import { recordStep, signedInLogin, stepRecorder } from '../step-trace.ts';
import { errorMessage, failAction, textOf } from '../runtime.ts';
import type { Agent, Context } from '../runtime.ts';
import { isRecord, now } from '../steps/shared.ts';
import { runColumnAgent } from '../steps/column.ts';

/**
 * The card id of the spec that an action names (`#12`, `12` or `s3`). A number that no spec has is refused; any other
 * text is passed on as it is, for the action to refuse.
 */
function specIdOf(store: Store, input: JsonObject, key = 'id'): string {
  const ref = textOf(input, key, 60);
  const spec = store.specByRef(ref);
  if (spec) return spec.id;
  const issue = /^#?(\d+)$/.exec(ref)?.[1];
  if (issue !== undefined) throw new Refusal(`There is no spec for issue #${issue} in this workspace. Sync to pull it, or use the card id (s3).`);
  return ref;
}

/**
 * A named dependency as `changeSpec` and the picker take it: the card id of its spec, or `#N` for a number that no spec
 * here has, which a stored list may hold.
 */
function dependencyRef(store: Store, ref: string): string {
  const named = ref.trim();
  return store.specByRef(named)?.id ?? (/^\d+$/.test(named) ? `#${named}` : named);
}

/** Changes a spec and applies the rules of the flow: column limits and column agents. */
export function changeSpec(context: Context, id: string, patch: { title?: string; body?: string; column?: string; dependencies?: string[] }): Spec {
  const { store } = context;
  const spec = store.getSpec(id);
  if (!spec) throw new Refusal('That spec no longer exists.');
  const title = patch.title ?? spec.title;
  const body = patch.body === undefined ? spec.body : dropTrailingBlock(patch.body);
  const column = patch.column ?? spec.column;
  if (!title) throw new Refusal('A spec needs a title.');
  const target = store.flow.columns.find((c) => c.id === column);
  if (!target) throw new Refusal(`There is no column "${column}".`, { missing: { item: 'flow column' } });
  const moved = column !== spec.column;
  // The spec itself and new unknown ids are dropped. A stored reference to a deleted spec stays until it is removed.
  const specs = store.allSpecs();
  const stored = dependencyEntries(spec.dependencies ?? [], specs);
  const dependencies = patch.dependencies
    ? dependencyEntries(patch.dependencies, specs).filter((entry) => {
        const found = dependencyTarget(entry, specs);
        return found?.id !== id && (found !== undefined || stored.includes(entry));
      })
    : stored;
  const depsChanged = JSON.stringify(dependencies) !== JSON.stringify(stored);
  if (!moved && !depsChanged && title === spec.title && body === spec.body) return spec;
  // The rules of the flow: a refused move changes nothing, so the card stays where it is. The refusal is a blocked trace.
  const refuse = (reason: string): never => {
    void recordStep(context, spec, 'move-card', { outcome: 'blocked', reason, metadata: { to_column: column } });
    throw new Refusal(reason);
  };
  if (moved && spec.theirs) refuse(conflictRefusal(spec));
  if (moved) {
    const check = checkMove(store.flow, { body }, spec.column, column);
    if (!check.allowed) refuse(check.message);
  }
  if (moved && target.wipLimit && store.specs().filter((s) => s.column === column).length >= target.wipLimit) {
    refuse(`"${target.title}" already holds its limit of ${target.wipLimit} specs.`);
  }
  // Moving the card is one of the ways a person clears the "human needed" mark.
  // While in conflict the text is not shared, so an edit of it does not make the local column win over GitHub's.
  const next: Spec = { ...spec, title, body, column, dependencies: dependencies.length > 0 ? dependencies : undefined, dirty: spec.theirs ? spec.dirty : true, updatedAt: now(),...(moved ? { humanNeeded: undefined, humanQuestions: undefined } : {}) };
  store.saveSpec({ ...next, ...replacesDamaged(spec, next) });
  // The move cleared the mark, so an answer form of this spec has nothing left to ask.
  if (moved && spec.humanNeeded !== undefined) context.show?.({ close: 'answers', id });
  context.changes?.push(moved ? `moved "${title}" to ${target.title}` : `changed the spec "${title}"`);
  // Each step is traced once it is done, with the spec as it was at the start.
  if (moved) void recordStep(context, spec, 'move-card', { outcome: 'done', metadata: { to_column: column }, log: { agent: 'spec', message: `moved "${title}" to ${target.title}` } });
  const changed = [title !== spec.title && 'title', body !== spec.body && 'body', depsChanged && 'dependencies'].filter((field): field is string => typeof field === 'string');
  // An edit in the web app writes no Activity line (a person saves often); one from the command line or over MCP
  // does, so that what a harness changed can be seen there.
  const editLog = store.origin ? { log: { agent: 'spec', message: `edited "${title}" (${changed.join(', ')})` } } : {};
  if (changed.length > 0) void recordStep(context, spec, 'edit-spec', { outcome: 'done', metadata: { changed: changed.join(',') }, input: { title, text: body }, ...editLog });
  // What the column's agent changes later is not a change of this request.
  if (moved && target.agent) void runColumnAgent({ ...context, changes: undefined, show: undefined }, id);
  return next;
}

/** Creates a spec in the first column: the `create-spec` step is recorded and the activity log gets its line. Opens nothing. */
export function createSpec(context: Context, title: string, text: string | undefined): Spec {
  const body = text === undefined ? undefined : dropTrailingBlock(text);
  const spec = context.store.createSpec({ title, body });
  context.changes?.push(`created the spec "${title}"`);
  void recordStep(context, spec, 'create-spec', { outcome: 'done', input: { title, text: body }, log: { agent: 'spec', message: `created "${title}"` } });
  return spec;
}

/** The title and body an editor loaded, as its buttons send them back; undefined from the command line. */
function loadedText(value: unknown): Text | undefined {
  return isRecord(value) && typeof value.title === 'string' && typeof value.body === 'string' ? { title: value.title, body: value.body } : undefined;
}

/** "Keep mine" or "Take theirs", from the panel or the command line. The panel also shows why one was refused. */
async function resolveConflict(context: Context, input: Record<string, unknown>, choose: typeof keepMine, label: string): Promise<void> {
  const { store, dashboard, github } = context;
  const id = specIdOf(store, input as JsonObject);
  // The selection of the host's panel lives in its window, which sends it; else it is that of the server's open panel.
  const unsavedDeps = (): boolean => {
    if (!context.host) return dashboard.unsavedDeps(id);
    if (!Array.isArray(input.dependencies)) return false;
    const specs = store.allSpecs();
    const sorted = (entries: string[]): string => JSON.stringify(dependencyEntries(entries, specs).sort());
    const sent = input.dependencies.filter((d): d is string => typeof d === 'string').map((d) => dependencyRef(store, d));
    return sorted(sent) !== sorted(store.getSpec(id)?.dependencies ?? []);
  };
  try {
    const spec = store.getSpec(id);
    if (!spec) throw new Refusal('That spec no longer exists.');
    // A damaged block alone can only be replaced ("Keep mine").
    if (!spec.theirs && !(choose === keepMine && spec.damaged)) throw new Refusal(`"${spec.title}" has no conflict to resolve.`);
    if (!github) throw new Refusal('No GitHub repository was found, so the issue cannot be read.');
    // "Take theirs" must not lose typing: the panel sends what it holds and what it loaded.
    const loaded = loadedText(input.loaded);
    if (choose === takeTheirs && loaded && rawTextHash({ title: String(input.title ?? ''), body: String(input.body ?? '') }) !== rawTextHash(loaded)) {
      throw new Refusal('Save or discard your edits first.');
    }
    // The same for a column or a dependency chosen in the panel and not saved: the reload would reset it.
    const chosen = Array.isArray(input.column) ? input.column[0] : input.column;
    if (choose === takeTheirs && ((typeof chosen === 'string' && chosen !== spec.column) || unsavedDeps())) {
      throw new Refusal('Save or discard your edits first.');
    }
    // "Keep mine" can bring in a field or a text that changed on the issue alone and reload the panel: a dependency
    // picked and not saved would be reset, so it is saved or dropped first. Typed title and text survive the reload.
    if (choose === keepMine && spec.theirs && unsavedDeps()) throw new Refusal('Save or drop the dependency changes first.');
    dashboard.conflictNote(id, '');
    const title = await choose(store, github, id, (await signedInLogin(context)) ?? 'a person');
    dashboard.status(`${label}: resolved the conflict of "${title}".`);
  } catch (error) {
    // A refusal reads in the panel as in the status line.
    dashboard.conflictNote(id, error instanceof Refusal ? refusalError(error).message : githubText('spec', error));
    throw error;
  }
}

// ---------------------------------------------------------------------------
// spec: creates, edits and moves specs.

/** Shares an archive or restore with GitHub at once, so the issue is closed or reopened. Returns a sentence for the status line. */
async function shareNow(context: Context, github: GitHub | undefined): Promise<string> {
  if (!github) return ' Sync to share it.';
  try {
    const report = await syncOnce(context.store, github, { record: stepRecorder(context), move: (id, column) => void changeSpec(context, id, { column }) });
    context.autoSync?.succeeded();
    return report.notes.length > 0 ? ` ${report.notes.join(' ')}` : ' Shared with GitHub.';
  } catch (error) {
    // A sync writes as it goes, so what it changed is not known after a refusal either.
    if (isGitHubError(error)) return ` It was not shared yet. ${githubText('spec', error, { outcome: 'unknown' })}`;
    return ` It was not shared yet (${errorMessage(error)}); sync to retry.`;
  }
}

/** Refuses a request of the Spec panel; `reason` is a full sentence without an id. */
function refusePanel(context: Context, reason: string): void {
  failAction(context, 'spec', refusedRequest({ outcome: 'nothing' }, { reason }));
}

/** A change of the dependency picker: only the open panel of the spec has one. */
function onOpenPanel(context: Context, id: string, change: () => void): void {
  if (context.dashboard.editingSpec !== id) return refusePanel(context, PANEL_NOT_OPEN);
  change();
}

/** Refresh and *Show costs* of the Traces section. */
async function readTraces(context: Context, id: string, cost: boolean): Promise<void> {
  const { dashboard } = context;
  const refused = context.host ? await dashboard.readTracesFor(id, cost) : await dashboard.readTraces(id, cost);
  if (refused) refusePanel(context, refused);
}

/** What a person answered to one question, as text; empty when nothing was answered. Only the options that were offered count. */
function answerTo(question: HumanQuestion, given: unknown): string {
  const entry: Record<string, unknown> = isRecord(given) ? given : { text: given };
  const words = (value: unknown, max: number): string => (typeof value === 'string' ? cutText(value.trim(), max) : '');
  if (question.kind === 'text') return words(entry.text, 2000);
  const picked = (Array.isArray(entry.pick) ? entry.pick : [entry.pick]).filter((p): p is string => typeof p === 'string' && (question.options ?? []).includes(p));
  const chosen = question.kind === 'one' ? picked.slice(0, 1) : [...new Set(picked)];
  return [...chosen, words(entry.other, 500)].filter(Boolean).join(', ');
}

export const specAgent: Agent = {
  name: 'spec',
  description: 'Creates, edits and moves specs.',
  actions: {
    create: (input, context) => {
      const { dashboard } = context;
      const title = textOf(input, 'title', 200);
      if (!title) throw new Refusal('Type a title for the new spec.');
      const body = typeof input.body === 'string' ? cutText(input.body, 60_000) : undefined;
      const spec = createSpec(context, title, body);
      dashboard.setAppData('/draft/title', '');
      // The command line asks not to open the editor in somebody's browser.
      if (input.open !== false) {
        dashboard.openSpec(spec.id);
        context.show?.({ open: 'spec', id: spec.id });
      }
      dashboard.status(`Created "${title}". Write the spec, then sync to share it as an issue.`);
    },
    open: (input, { store, dashboard, show }) => {
      const id = specIdOf(store, input);
      dashboard.openSpec(id);
      show?.({ open: 'spec', id });
    },
    // The plain editor, also for a spec that waits for a person ("Open the full spec" in the answer form).
    edit: (input, { store, dashboard, show }) => {
      const id = specIdOf(store, input);
      dashboard.openEditor(id);
      show?.({ open: 'spec', id, full: true });
    },
    // The Traces section of the Spec panel: Refresh reads the issue's steps again; "Show the tree" opens one step's tree.
    traces: (input, context) => readTraces(context, specIdOf(context.store, input), false),
    // *Show costs*: the same rows with their costs, within the budget of the cost reads.
    traceCosts: (input, context) => readTraces(context, specIdOf(context.store, input), true),
    tree: (input, { dashboard, show }) => {
      const trace = textOf(input, 'trace', 100);
      // Without the reads only the status line says why, and no panel opens.
      if (trace && dashboard.readsTraces) show?.({ open: 'trace_tree', id: trace });
      return dashboard.showTraceTree(trace);
    },
    // A node selected in that tree: its detail is shown beside the tree.
    treeSelect: (input, { dashboard }) => dashboard.selectTraceNode(textOf(input, 'id', 200)),
    // A person answers the questions of a marked spec: the answers go to the spec and its issue, and the mark is cleared.
    answer: (input, context) => {
      const { store, dashboard } = context;
      const id = specIdOf(store, input);
      // Answers typed against other questions, or for a spec that no longer waits, are not recorded.
      checkBase(context, input.base, () => {
        const held = store.getSpec(id);
        return held?.humanNeeded === undefined ? undefined : answerFields(held);
      });
      const spec = store.getSpec(id);
      if (!spec) throw new Refusal('That spec no longer exists.');
      if (spec.humanNeeded === undefined) throw new Refusal(`"${spec.title}" is not marked "human needed".`);
      const given = isRecord(input.answers) ? input.answers : {};
      const questions = questionsToAnswer(spec.humanQuestions);
      const answers = questions.map((question) => answerTo(question, given[question.id]) || (question.answer ?? ''));
      if (answers.every((answer) => !answer)) throw new Refusal('Answer at least one question, or clear the mark without answering.');
      const day = now().slice(0, 10);
      const quote = (text: string): string => text.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n');
      const section = [
        `## Answers (${day})`,
        ...questions.map((question, index) => `${quote(`Q${index + 1}: ${question.text}`)}\n>\n${quote(`A: ${answers[index] || 'not answered'}`)}`),
      ].join('\n\n');
      const answered: Spec = {
        ...spec,
        body: `${spec.body.trimEnd()}\n\n${section}\n`.trimStart(),
        pendingComments: [...spec.pendingComments, section],
        humanNeeded: undefined,
        humanQuestions: undefined,
        dirty: true,
        updatedAt: now(),
      };
      store.saveSpec({ ...answered, ...replacesDamaged(spec, answered) });
      context.changes?.push(`recorded the answers to "${spec.title}"`);
      if (store.usage(spec.id).stoppedBy) store.resetUsage(spec.id);
      void recordStep(context, spec, 'answer-questions', {
        outcome: 'done',
        metadata: { answered: answers.filter(Boolean).length, questions: answers.length },
        input: section,
        log: { agent: 'spec', message: `recorded the answers to "${spec.title}" and cleared the "human needed" mark` },
      });
      // A request of the host leaves the server's answer form of another spec alone.
      if (!context.host || dashboard.answeringSpec === spec.id) dashboard.closeSurface(ANSWER_SURFACE);
      context.show?.({ close: 'answers', id: spec.id });
      dashboard.status(`Recorded ${answers.filter(Boolean).length} of ${answers.length} answers for "${spec.title}". The column's agent looks at it again on the next run.`);
    },
    move: async (input, context) => {
      const id = specIdOf(context.store, input, 'card');
      const column = textOf(input, 'column', 60);
      const spec = context.store.getSpec(id);
      // A drop inside a column whose view sorts it would reorder cards that the view orders: refused. Another column is not.
      if (spec && spec.column === column && context.dashboard.columnSorted(column)) {
        throw new Refusal(`The order of this column is fixed by its view (sorted), so "${spec.title}" cannot be reordered in it. Move it to another column, or reset the view.`);
      }
      await byHand(context, id, column, () => changeSpec(context, id, { column }));
    },
    // The filter of the Done column: a mode, or a one-item list as the picker binds it. Only the display changes.
    doneFilter: (input, { dashboard }) => {
      const picked = Array.isArray(input.mode) ? input.mode[0] : input.mode;
      const found = DONE_MODES.find((m) => m.value === picked);
      if (!found) throw new Refusal(`Pick a filter: ${DONE_MODES.map((m) => m.value).join(', ')}.`);
      dashboard.setDoneFilter(found.value);
    },
    save: async (input, context) => {
      const selected = Array.isArray(input.column) ? input.column[0] : input.column;
      let body = typeof input.body === 'string' ? cutText(input.body, 60_000) : undefined;
      let title: string | undefined = textOf(input, 'title', 200);
      const id = specIdOf(context.store, input);
      // A drafted save of the web app, typed against `base`: a title or text that it leaves out stays as it is.
      if (input.base !== undefined && input.title === undefined) title = undefined;
      const checkDraft = (): void => {
        if (input.base === undefined) return;
        checkBase(context, input.base, () => {
          const held = context.store.getSpec(id);
          return held && specFields(held);
        });
        const held = context.store.getSpec(id);
        if (!held) return;
        const fields = specFields(held);
        checkHidden(context, title === undefined ? undefined : fields.title, body === undefined ? undefined : fields.body);
      };
      checkDraft();
      const before = context.store.getSpec(id);
      const loaded = loadedText(input.loaded);
      // An editor that holds an older text: untouched, it keeps the stored text; typed in, the typed text is saved and marked.
      let older = false;
      if (before && loaded && rawTextHash(loaded) !== rawTextHash(before)) {
        const typed = { title: title || before.title, body: body ?? before.body };
        if (rawTextHash(typed) === rawTextHash(loaded)) title = body = undefined;
        else older = rawTextHash(typed) !== rawTextHash(before);
      }
      const column = typeof selected === 'string' ? selected : undefined;
      const spec = await byHand(context, id, column, () => {
        // Again, in the same step as the write: a claim of the move may have been waited for.
        checkDraft();
        return changeSpec(context, id, {
          title,
          body,
          column,
          // Absent from the action: the stored dependencies stay as they are.
          dependencies: Array.isArray(input.dependencies) ? input.dependencies.filter((d): d is string => typeof d === 'string').map((d) => dependencyRef(context.store, d)) : undefined,
        });
      });
      if (older && loaded && markOlderSave(context.store, id, loaded)) {
        const why = 'This spec changed elsewhere while you were editing; choose Keep mine or Take theirs.';
        context.store.log('spec', `saved "${spec.title}" from an editor with an older text, and marked it "conflict"`);
        return context.dashboard.status(why);
      }
      context.dashboard.status(`Saved "${spec.title}".`);
    },
    keepMine: (input, context) => resolveConflict(context, input, keepMine, 'Keep mine'),
    takeTheirs: (input, context) => resolveConflict(context, input, takeTheirs, 'Take theirs'),
    // The Dependencies section of the Spec panel: these change `/spec/depSel` and the picker only; Save persists them.
    depToggle: (input, context) => {
      const id = specIdOf(context.store, input);
      onOpenPanel(context, id, () => context.dashboard.toggleDepPicker(id));
    },
    depFilter: (input, context) => {
      const id = specIdOf(context.store, input);
      onOpenPanel(context, id, () => context.dashboard.applyDepFilter(id, textOf(input, 'filter', 200), input.showDone === true));
    },
    depAdd: (input, context) => {
      const id = specIdOf(context.store, input);
      onOpenPanel(context, id, () => context.dashboard.addDep(id, dependencyRef(context.store, textOf(input, 'dep', 60))));
    },
    depRemove: (input, context) => {
      const id = specIdOf(context.store, input);
      onOpenPanel(context, id, () => context.dashboard.removeDep(id, dependencyRef(context.store, textOf(input, 'dep', 60))));
    },
    run: async (input, context) => {
      const spec = context.store.getSpec(specIdOf(context.store, input));
      const column = context.store.flow.columns.find((c) => c.id === spec?.column);
      if (!spec || !column) throw new Refusal('That spec no longer exists.');
      if (!column.agent) throw new Refusal(`The column "${column.title}" has no agent. Assign one in the Flow tab.`);
      if (!context.store.getAgent(column.agent)) throw new Refusal(`The agent "${column.agent}" no longer exists.`, { missing: { item: 'agent', name: column.agent } });
      // Why it was marked can hold raw detail of a failed step, so the public message leaves it out.
      if (spec.humanNeeded !== undefined) throw new Refusal(`"${spec.title}" is marked "human needed" (${spec.humanNeeded}). Clear the mark first.`, { reason: `"${spec.title}" is marked "human needed". Clear the mark first.` });
      if (spec.theirs) throw new Refusal(conflictRefusal(spec));
      if (context.store.externalAgent(column.id)) throw new Refusal(`"${spec.title}" is waiting for a worker: ${column.agent} is external, so a session takes it with agent_mut_take.`);
      // The step would refuse it too, without saying so.
      if (context.store.running.has(spec.id)) return failAction(context, 'spec', refusedRequest({ outcome: 'nothing' }, { reason: `An agent is already working on "${spec.title}".` }));
      context.dashboard.status(`${column.agent} is working on "${spec.title}"…`);
      void runColumnAgent(context, spec.id);
    },
    // Ends the claim that this process holds on a spec, as after a move by hand.
    release: async (input, context) => {
      const { store, bus, dashboard } = context;
      const spec = store.getSpec(specIdOf(store, input));
      if (!spec) throw new Refusal('That spec no longer exists.');
      if (!bus || spec.issue === undefined) throw new Refusal(`"${spec.title}" has no claim to release.`);
      let released: boolean;
      try {
        released = await bus.release(spec.issue, 'gave_up');
      } finally {
        dashboard.claimChanged();
      }
      if (!released) return dashboard.status(`This workspace holds no claim of "${spec.title}".`);
      store.log('spec', `released the claim of "${spec.title}"`);
      dashboard.status(`Released the claim of "${spec.title}".`);
    },
    // Asks first: nothing changes until `archiveConfirm`.
    // The host draws its own confirmation, so the server makes none for it.
    archive: (input, { store, dashboard, host, show }) => {
      const id = specIdOf(store, input);
      if (!host) dashboard.confirmArchive(id);
      else if (!store.getSpec(id)) throw new Refusal('That spec no longer exists.');
      show?.({ open: 'archive', id });
    },
    archiveConfirm: async (input, context) => {
      const { store, dashboard, github } = context;
      const spec = store.archiveSpec(specIdOf(store, input));
      context.changes?.push(`archived "${spec.title}"`);
      dashboard.closeSurface(ARCHIVE_SURFACE);
      void recordStep(context, spec, 'archive-spec', { outcome: 'done', log: { agent: 'spec', message: `archived "${spec.title}"` } });
      dashboard.status(`Archived "${spec.title}".${await shareNow(context, github)}`);
      // The panel of the spec closes, and its confirmation with it.
      context.show?.({ close: 'spec', id: spec.id });
    },
    restore: async (input, context) => {
      const { store, dashboard, github } = context;
      const spec = store.getSpec(specIdOf(store, input));
      if (!spec?.archived) throw new Refusal('That spec is not archived.');
      const restored = store.restoreSpec(spec.id);
      context.changes?.push(`restored "${restored.title}"`);
      const first = store.flow.columns.find((c) => c.id === restored.column);
      store.log('spec', `restored "${restored.title}" to ${first?.title ?? restored.column}`);
      dashboard.status(`Restored "${restored.title}" to ${first?.title ?? restored.column}.${await shareNow(context, github)}`);
    },
    // A person clears the "human needed" mark, for example after answering the question.
    clear: (input, context) => {
      const { store, dashboard } = context;
      const spec = store.getSpec(specIdOf(store, input));
      if (!spec) throw new Refusal('That spec no longer exists.');
      if (spec.humanNeeded === undefined) return dashboard.status(`"${spec.title}" is not marked "human needed".`);
      store.setHumanNeeded(spec.id, undefined);
      context.show?.({ close: 'answers', id: spec.id });
      context.changes?.push(`cleared the "human needed" mark of "${spec.title}"`);
      const cleared = store.getSpec(spec.id)!;
      store.saveSpec({ ...cleared, ...replacesDamaged(spec, cleared) });
      // A person resuming a spec that a limit stopped starts its count again.
      if (store.usage(spec.id).stoppedBy) store.resetUsage(spec.id);
      void recordStep(context, spec, 'clear-human-needed', { outcome: 'done', log: { agent: 'spec', message: `cleared the "human needed" mark of "${spec.title}"` } });
      dashboard.status(`Cleared the mark of "${spec.title}". A run takes it up again.`);
    },
  },
};
