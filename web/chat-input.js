// The keyboard and storage rules of the chat, and the chat as a panel of the panel host (`chatPanel`, at the end).
// Nothing here uses DOM globals, so the rules can be tested. The browser keeps the open state, the width and the last
// sent message of the chat per browser (localStorage) and per project (`projectStorage`); the draft is the window's own
// (drafts.js). `handleFieldKey`, `startingText`, `keepField`, `shouldReopen`, `isDocked` and the draft kept here were
// those of the chat that the renderer drew: nothing of the app calls them any more.

import { DELETE_QUESTION, NO_CONVERSATIONS, chatRequest, chatView, clearsDraft } from './chat-view.js';

export const NARROW_LIMIT = 900;
export const DEFAULT_WIDTH = 380;
export const MIN_WIDTH = 300;
export const MAX_WIDTH = 800;

const KEYS = { open: 'agent-mut.chat.open', width: 'agent-mut.chat.width', draft: 'agent-mut.chat.draft', last: 'agent-mut.chat.last' };

/** The chat is docked beside the board on a window wider than 900 px; narrower, it is the modal. */
export function isDocked(surfaceId, windowWidth) {
  return surfaceId === 'chat' && windowWidth > NARROW_LIMIT;
}

/** A width kept between the minimum and the maximum; anything that is not a number gives the default. */
export function clampWidth(value) {
  const width = Number(value);
  if (!Number.isFinite(width) || width <= 0) return DEFAULT_WIDTH;
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(width)));
}

function read(storage, key) {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function write(storage, key, value) {
  try {
    if (value === '' || value === undefined) storage.removeItem(key);
    else storage.setItem(key, value);
  } catch {
    // A full or blocked storage only means that nothing is remembered.
  }
}

/**
 * `storage` with the repository name added to each key, so that a port that another project used before does not
 * bring its chat along. The renderer reaches every `agent-mut.chat.*` key through it.
 */
export function projectStorage(storage, repo) {
  const keyed = (key) => `${key}:${repo}`;
  return {
    getItem: (key) => storage.getItem(keyed(key)),
    setItem: (key, value) => storage.setItem(keyed(key), value),
    removeItem: (key) => storage.removeItem(keyed(key)),
  };
}

export const loadOpen = (storage) => read(storage, KEYS.open) === '1';
export const saveOpen = (storage, open) => write(storage, KEYS.open, open ? '1' : '0');
export const loadWidth = (storage) => clampWidth(read(storage, KEYS.width));
export const saveWidth = (storage, width) => write(storage, KEYS.width, String(clampWidth(width)));
export const loadDraft = (storage) => read(storage, KEYS.draft) ?? '';
export const saveDraft = (storage, text) => write(storage, KEYS.draft, text);
export const loadLast = (storage) => read(storage, KEYS.last) ?? '';
export const saveLast = (storage, text) => write(storage, KEYS.last, text);

/**
 * What a key press in the chat field does: `send` for Enter, `recall` for Arrow up in an empty field when there is a
 * last message, and nothing (undefined) for Shift+Enter, which inserts a line, and for everything else.
 */
export function fieldKey(event, value, last) {
  if (event.isComposing) return undefined;
  if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) return 'send';
  if (event.key === 'ArrowUp' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && value === '' && last !== '') return 'recall';
  return undefined;
}

/**
 * A key press in the chat field. Enter sends the trimmed text (`send(text)`) and empties the field and the saved draft;
 * Shift+Enter is left to the browser, which inserts a line; Arrow up in an empty field puts the last sent message back.
 * `change(value)` tells the data model what the field holds now. Returns what was done: 'send', 'recall' or undefined.
 */
export function handleFieldKey(event, field, { storage, last, send, change }) {
  const action = fieldKey(event, field.value, last);
  if (action === 'recall') {
    event.preventDefault();
    field.value = last;
    change(last);
    saveDraft(storage, last);
    return 'recall';
  }
  if (action === 'send') {
    event.preventDefault();
    const text = field.value.trim();
    if (!text) return undefined;
    field.value = '';
    change('');
    saveDraft(storage, '');
    send(text);
    return 'send';
  }
  return undefined;
}

/** What a new chat field starts with: the text the agents put there, else the draft kept in the browser. */
export function startingText(storage, fromAgents) {
  return typeof fromAgents === 'string' && fromAgents !== '' ? fromAgents : loadDraft(storage);
}

/**
 * When a surface is drawn again, the field that is on screen stays the field: it goes back in place of the new one,
 * so that the text, the caret and the focus are never lost. It takes the agents' text only when that differs from
 * what it holds (`wanted`, from the data model, which every keystroke updates). Returns the field that is on screen.
 */
export function keepField(old, fresh, wanted) {
  if (!old || !fresh) return fresh;
  if (typeof wanted === 'string' && old.value !== wanted) old.value = wanted;
  fresh.replaceWith(old);
  return old;
}

/** A chat that was open before a reload is opened again once the app surface is there, whatever the delay. */
export const shouldReopen = (wasOpen, isOpen) => wasOpen && !isOpen;

/**
 * Whether a key press moves the focus to the chat field from anywhere: Ctrl/Cmd+K always, and `/` when no field
 * has focus (`typing`).
 */
export function isFocusShortcut(event, typing) {
  if (event.isComposing) return false;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') return true;
  return event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !typing;
}

/** Whether `element` is somewhere text is typed: an input, a textarea, a select or an editable node. */
export function isTyping(element) {
  if (!element) return false;
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName) || element.isContentEditable === true;
}

// --- The chat as a panel of the panel host (see panels.js) ---------------------

/** The slot of the message field in the drafts. */
const SLOT = 'chat';
/** How near the end of the conversation counts as at its end, in pixels. */
const STICK_SLACK = 8;

/**
 * The chat, with what `chatPanelData` of src/agents/dashboard.ts shows but no generated screen, read from the `chat`
 * area. `drafts` keeps the message, `storage` (`projectStorage` of localStorage) the last sent one, `openAgent(name)`
 * shows an agent in this window's Agents tab. Of `panel`, `openSpec()` is the spec that is open in this window and
 * `entry.history` whether the list of earlier conversations is open.
 *
 * A control that a failure can stand beside names its item in its own id, which is what the place of a panel's action
 * is made of (see `panelAct` of renderer.js).
 */
export function chatPanel({ el, drafts, storage, openAgent }, panel) {
  const { entry } = panel;
  /** The conversation that is asked to be deleted. */
  let asked;
  /**
   * The controls whose action is not answered yet: a second press sends nothing. By control, the start of the app the
   * action was sent to: after a restart its answer never comes.
   */
  const pending = new Map();
  let list;
  let field;
  /** Set when the field is to take the focus before it is drawn. */
  let wantsFocus = false;

  const repaint = () => panel.tab().repaint();
  const draft = () => drafts.get(SLOT)?.value ?? '';
  const act = (component, name, context = {}, applied) => panel.act(component, name, context, applied);

  function once(component, name, context = {}) {
    if (pending.get(component) === panel.startId()) return;
    pending.set(component, panel.startId());
    panel.act(component, name, context, undefined, () => pending.delete(component));
  }

  function write(value) {
    if (value === '') drafts.drop(SLOT);
    else drafts.edit(SLOT, '', value);
  }

  /** Sends what the field holds; it is emptied only once the message is accepted. */
  function send() {
    if (drafts.busy(SLOT)) return;
    const sent = draft();
    const text = sent.trim();
    if (text) saveLast(storage, text);
    const request = chatRequest(text, panel.openSpec());
    drafts.send(SLOT);
    panel.act('chat_send', request.name, request.context, undefined, (accepted) => {
      // Nothing of the message is read back: the send is over either way, and the field is free again.
      drafts.answered(SLOT, false);
      if (!clearsDraft(accepted, sent, draft())) return;
      drafts.drop(SLOT);
      if (field.value === sent) field.value = '';
    });
  }

  /** Made once: a redraw moves the same node, so that what is being typed is never replaced. */
  function messageField() {
    if (!field) {
      field = el('textarea', {
        class: 'input',
        rows: 4,
        dataset: { key: 'chat_input|', place: 'panel-chat|chat_input|' },
        oninput: () => write(field.value),
        onkeydown: (event) => {
          const last = loadLast(storage);
          const action = fieldKey(event, field.value, last);
          if (!action) return;
          event.preventDefault();
          if (action === 'recall') {
            field.value = last;
            write(last);
          } else if (field.value.trim()) send();
        },
      });
    }
    if (field.value !== draft()) field.value = draft();
    if (wantsFocus) {
      wantsFocus = false;
      // Once it is on the page.
      queueMicrotask(() => field.focus());
    }
    return el('label', { class: 'field' }, el('span', { class: 'field-label' }, 'Message'), field);
  }

  function proposal(ui, current, index, one) {
    const item = `${current}_${index}_${one.proposal}`;
    const which = { message: index, proposal: one.proposal };
    const apply = `chat_apply_${item}`;
    let below = null;
    if (one.apply !== null) {
      below = ui.row(
        'center',
        ui.button(apply, one.apply, () => once(apply, 'chat.accept', which), { variant: 'primary' }),
        ui.button(`chat_dismiss_${item}`, 'Dismiss', () => once(`chat_dismiss_${item}`, 'chat.dismiss', which)),
      );
    } else if (one.link) {
      const { kind, id, label } = one.link;
      const component = `chat_open_${item}`;
      below = ui.row(
        'center',
        ui.button(component, label, () => {
          if (kind === 'spec') return panel.open('spec', { id, opener: `${component}|` });
          openAgent(id);
          act(component, 'agent.edit', { name: id });
        }, { plain: true }),
      );
    }
    let state = null;
    if (one.state) {
      state = ui.plain(one.state, 'caption');
      // A refusal of a press that came too late stays beside the proposal, whose buttons are gone.
      state.dataset.place = `panel-chat|${apply}|`;
    }
    return ui.card(ui.column(ui.plain(one.title, 'h4'), ui.text(one.body), below, state));
  }

  function message(ui, current, one) {
    return ui.card(
      ui.column(
        ui.row('center', ui.text(one.author, 'h5'), ui.text(one.time, 'caption')),
        one.plain ? ui.plain(one.plain) : null,
        one.about ? ui.plain(one.about, 'caption') : null,
        one.markdown ? ui.text(one.markdown) : null,
        one.opened
          ? ui.column(
              ui.button(`chat_saved_${one.index}`, one.opened.label, () => act(`chat_saved_${one.index}`, 'screens.open', { id: one.opened.id }), { plain: true }),
              ui.plain(one.opened.note, 'caption'),
            )
          : null,
        one.read ? ui.plain(one.read, 'caption') : null,
        ...one.proposals.map((item) => proposal(ui, current, one.index, item)),
      ),
    );
  }

  /** The conversation, kept at its end unless the person scrolled away from it. */
  function conversation(ui, view) {
    const atEnd = !list?.isConnected || list.scrollHeight - list.scrollTop - list.clientHeight <= STICK_SLACK;
    const node = el('div', { class: 'list list-stick', dataset: { key: 'chat_messages|' } }, ...view.messages.map((one) => message(ui, view.current, one)));
    list = node;
    // Once it is on the page, where it has a height.
    if (atEnd) queueMicrotask(() => (node.scrollTop = node.scrollHeight));
    return node;
  }

  function history(ui, view) {
    if (!entry.history) return null;
    const closed = () => {
      entry.history = false;
      panel.save();
      repaint();
    };
    const rows = view.history.map(({ id, label }) => {
      const open = `chat_reopen_${id}`;
      const remove = `chat_delete_${id}`;
      const ask = (value) => {
        asked = value;
        repaint();
      };
      return ui.row(
        'center',
        ui.button(open, label, () => act(open, 'chat.reopen', { id }, closed), { plain: true }),
        ...(asked === id
          ? [
              ui.plain(DELETE_QUESTION, 'caption'),
              ui.button(
                remove,
                'Delete',
                () => {
                  asked = undefined;
                  act(remove, 'chat.delete', { id, confirm: true });
                  repaint();
                },
                { variant: 'primary' },
              ),
              ui.button(`chat_keep_${id}`, 'Cancel', () => ask(undefined)),
            ]
          : [ui.button(remove, 'Delete', () => ask(id))]),
      );
    });
    return ui.column(...rows, rows.length === 0 ? ui.plain(NO_CONVERSATIONS, 'caption') : null);
  }

  /** The suggestions of an empty conversation, and the saved screens. */
  function suggestions(ui, view) {
    return ui.row(
      'center',
      ...view.suggestions.map((text, at) =>
        ui.button(`chat_suggestion_${at}`, text, () => {
          const request = chatRequest(text, panel.openSpec());
          once(`chat_suggestion_${at}`, request.name, request.context);
        }),
      ),
      view.idea
        ? ui.button('chat_idea', view.idea.text, () => {
            write(view.idea.fill);
            field.value = view.idea.fill;
            field.focus();
          })
        : null,
      ...view.savedScreens.map(({ id, label }) => ui.button(`chat_screen_${id}`, label, () => act(`chat_screen_${id}`, 'screens.open', { id }), { plain: true })),
    );
  }

  const live = (ui, value) => {
    const node = ui.plain(value, 'caption');
    node.setAttribute('aria-live', 'polite');
    return node;
  };

  return {
    areas: ['chat'],
    /** Focuses the message field, at once or when it is drawn (`/` and Ctrl/Cmd+K). */
    focus() {
      if (field?.isConnected) field.focus();
      else wantsFocus = true;
    },
    url: () => `/api/areas/chat?spec=${encodeURIComponent(panel.openSpec())}`,
    draw(data, ui) {
      const view = chatView(data);
      return ui.column(
        ui.text('Chat', 'h3'),
        history(ui, view),
        conversation(ui, view),
        live(ui, view.answering),
        view.stop ? ui.row('', ui.button('chat_stop', 'Stop', () => once('chat_stop', 'chat.stop'))) : null,
        live(ui, view.notice),
        view.retry ? ui.row('', ui.button('chat_retry', 'Try again', () => once('chat_retry', 'chat.retry'))) : null,
        view.queued.length > 0 ? ui.plain(view.queued.join('\n'), 'caption') : null,
        suggestions(ui, view),
        view.about ? ui.row('center', ui.plain(view.about, 'caption'), ui.button('chat_context_remove', 'Remove', () => act('chat_context_remove', 'chat.removeContext'))) : null,
        messageField(),
        ui.row(
          '',
          ui.button('chat_send', 'Send', send, { variant: 'primary' }),
          ui.button('chat_new', 'New conversation', () => once('chat_new', 'chat.new')),
          ui.button('chat_history_button', 'History', () => {
            entry.history = !entry.history;
            asked = undefined;
            panel.save();
            repaint();
          }),
        ),
      );
    },
  };
}
