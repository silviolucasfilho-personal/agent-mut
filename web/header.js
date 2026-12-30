// The header, the status line and the Ask box. They are made once and app.js puts the same element into the app's
// frame above the tabs, as the shell's (shell.js); a read of the `header` area only changes their texts, so that what
// is being typed is never replaced. What is typed in the Ask box and not sent is a draft of the window (drafts.js).

import { createBoardReads } from './board-reads.js';
import { chatRequest } from './chat-view.js';

/** The slot of the Ask box in the drafts. */
const ASK = 'ask';

/**
 * `deps` are those of the tabs (see tab.js), with `drafts`, `act(component, name, context, applied, host)`, which sends
 * an action of one of these controls, `open(panel, opener, options)` of the panel host and `openSpec()`, the id of the
 * spec that is open in this window ('' for none). `shown(area)` is told each read of the area that is drawn: the page
 * takes the status line's failure, the loader and the request pills from it. `settled()` is told each time a read has
 * given the header its texts, or the message that it failed: from the first time on it has its height.
 */
export function createHeader({ el, text, startId, request, stale, drawn, drafts, act, open, openSpec, shown, settled }) {
  const place = (id) => ({ key: `${id}|`, place: `app|${id}|` });
  const paragraph = (variant, value) => text(value, variant);
  const button = (id, label, onclick, variant = 'default') => el('button', { type: 'button', class: `button button-${variant}`, dataset: place(id), onclick }, label);
  /** Changes a text only when it is another one: a live region is not read out again. */
  const held = new Map();
  const put = (node, value) => {
    if (held.get(node) === value) return;
    held.set(node, value);
    node.innerHTML = paragraph('body', value).innerHTML;
  };

  const info = paragraph('caption', '');
  info.style.flex = '1 1 0';
  info.style.minWidth = '0';
  const autoSync = paragraph('body', 'Automatic sync: off');
  const health = paragraph('body', 'Health');
  const panelButton = (id, label, panel) => button(id, label, () => open(panel, `${id}|`), 'borderless');
  const top = el(
    'div',
    { class: 'row' },
    paragraph('h2', 'agent-mut'),
    info,
    // The label says the current state; pressing it switches.
    button('auto_sync', autoSync, () => act('auto_sync', 'sync.auto', {}), 'borderless'),
    button('sync_button', paragraph('body', 'Sync with GitHub'), () => act('sync_button', 'sync.run', {}), 'primary'),
    panelButton('chat_button', paragraph('body', 'Chat'), 'chat'),
    panelButton('settings_button', paragraph('body', 'Settings'), 'settings'),
    panelButton('health_button', health, 'health'),
    panelButton('langfuse_button', paragraph('body', 'Langfuse'), 'langfuse'),
  );
  top.style.alignItems = 'center';

  const status = paragraph('body', '');
  status.setAttribute('aria-live', 'polite');
  status.dataset.place = 'app|status_text|';
  const problem = el('p', { class: 'render-error', role: 'alert', hidden: true });
  /** The line of the server, and one that is not to be shown. */
  let line = '';
  let withheld = '';
  /** What is shown in the place of the withheld line. */
  let replacement = '';
  // A failure is drawn apart from the status line (see failures.js), so that no later message overwrites it.
  const showLine = () => put(status, line.startsWith('⚠') ? '' : line === withheld ? replacement : line);

  const field = el('input', {
    class: 'input',
    type: 'text',
    placeholder: 'e.g. "Use the columns Ideas, Doing, Done" or "Which specs are not shared yet?"',
    dataset: place('ask_prompt'),
    oninput: () => (field.value === '' ? drafts.drop(ASK) : drafts.edit(ASK, '', field.value)),
  });
  field.value = drafts.get(ASK)?.value ?? '';
  const ask = () => {
    const sent = field.value;
    // Once the message is accepted the chat opens to show the answer; the text goes, and what was typed since stays.
    const accepted = () => {
      open('chat', 'ask_button|', { focus: false });
      if (field.value !== sent) return;
      field.value = '';
      drafts.drop(ASK);
    };
    const request = chatRequest(sent, openSpec(), 'header');
    act('ask_button', request.name, request.context, accepted, request.host);
  };
  field.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    ask();
  });
  const label = el('label', { class: 'field' }, el('span', { class: 'field-label' }, 'Ask the agents'), field);
  label.style.flex = '1 1 0';
  label.style.minWidth = '0';
  const askRow = el('div', { class: 'row' }, label, button('ask_button', paragraph('body', 'Ask'), ask));
  askRow.style.alignItems = 'end';

  const node = el('div', { class: 'column app-header' }, top, el('div', { class: 'card' }, status), problem, askRow);

  const reads = createBoardReads({
    current: () => ({ startId: startId() }),
    request: ({ startId: id }) => request(`/api/areas/header?startId=${encodeURIComponent(id)}`),
    draw: (data) => {
      problem.hidden = true;
      put(info, data.info);
      put(autoSync, data.autoSync.label);
      put(health, data.health);
      line = data.status;
      showLine();
      shown(data);
      drawn();
      settled();
    },
    held: () => false,
    stale,
    failed: (message) => {
      problem.textContent = message;
      problem.hidden = false;
      settled();
    },
  });

  let asking = false;
  /** The calls of one turn make one read. */
  function refresh() {
    if (asking) return;
    asking = true;
    setTimeout(() => {
      asking = false;
      reads.read();
    }, 0);
  }

  return {
    node,
    refresh,
    /** Keeps `text` out of the status line, also when it is there now, and shows `instead` for it; '' for none. */
    withhold(text, instead = '') {
      withheld = text;
      replacement = instead;
      showLine();
    },
    /** An action was answered: what was read before it is not drawn, and the area is read again. */
    answered() {
      reads.outdate();
      refresh();
    },
  };
}
