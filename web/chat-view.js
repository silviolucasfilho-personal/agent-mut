// What the chat component (chatPanel of chat-input.js) shows of the `chat` area, and what it sends, kept free of DOM
// globals so it can be tested. The texts are those of `chatPanelData` of src/agents/dashboard.ts, but that no generated
// screen is shown.

/** What an answer says that has a screen and no text. */
export const SCREEN_ONLY = 'Screens are being removed, so this answer has nothing to show.';
/** A copy of `CHAT_ANSWERING` of src/agents/dashboard.ts: the chat answers without a run that names its step. */
export const ANSWERING = 'agent-mut is answering…';
export const STOPPED = 'Stopped';
export const NO_CONVERSATIONS = 'No earlier conversations.';
export const DELETE_QUESTION = 'Delete this conversation? This cannot be undone.';

const clockTime = (time) => new Date(time).toLocaleTimeString('en-GB');
const oneLine = (value) => value.replace(/\s+/g, ' ').trim();
const cut = (value) => (value.length > 80 ? `${value.slice(0, 79)}…` : value);

/** What is under a proposal that is not open: the button that opens what came of it, and the line that says it. */
function outcome({ state, card, link, result }) {
  const spec = (id, label) => ({ kind: 'spec', id, label });
  let opens = null;
  if (state === 'added' && card) opens = spec(card, `Added as ${card}`);
  else if (state === 'applied' && link?.id && link.kind === 'spec') opens = spec(link.id, `Open ${link.id}`);
  else if (state === 'applied' && link?.id && link.kind === 'agent') opens = { kind: 'agent', id: link.id, label: `Open the agent ${link.id}` };
  return { link: opens, state: state === 'dismissed' ? 'Dismissed' : state === 'applied' ? result || 'Applied' : '' };
}

function messageView(message) {
  const user = message.role === 'user';
  const screenOnly = !user && message.hadScreen === true && message.text.trim() === '';
  return {
    index: message.index,
    author: user ? 'You' : 'agent-mut',
    time: clockTime(message.time),
    // The person's own text is plain; an answer is Markdown.
    plain: user ? message.text : screenOnly ? SCREEN_ONLY : '',
    markdown: user || screenOnly ? '' : message.text,
    about: message.about ?? '',
    read: message.read?.length ? `Read: ${message.read.join(', ')}` : '',
    opened: message.opened ? { id: message.opened.id, label: `Open "${message.opened.name}"`, note: 'This is a saved screen.' } : null,
    proposals: (message.proposals ?? []).map((proposal) => ({
      proposal: proposal.proposal,
      title: proposal.title,
      body: proposal.body,
      // The label of the button that takes an open proposal; null for one that is settled.
      apply: proposal.state === 'open' ? proposal.apply : null,
      ...outcome(proposal),
    })),
  };
}

/** The `chat` area as the list of things to show. */
export function chatView(data) {
  const { run, busy } = data;
  const messages = data.messages.map(messageView);
  return {
    current: data.current ?? '',
    messages,
    answering: run?.state === 'running' ? `${run.step}…` : busy && !run ? ANSWERING : '',
    stop: run?.state === 'running',
    notice: run?.state === 'stopped' ? STOPPED : '',
    retry: run?.state === 'failed' && !busy,
    queued: data.queued.map((text) => oneLine(`Queued: ${cut(text)}`)),
    suggestions: messages.length === 0 ? data.suggestions : [],
    idea: messages.length === 0 ? data.idea : null,
    savedScreens: data.savedScreens,
    about: data.about,
    history: data.history.map(({ id, time, first }) => ({
      id,
      label: `${new Date(time).toLocaleDateString('en-GB')} ${clockTime(time)} · ${cut(oneLine(first))}${id === data.current ? ' (current)' : ''}`,
    })),
  };
}

/**
 * The request of a message: the host's, naming the spec that is open in the window (`spec`, '' for none). `from` says
 * where it came from, as the Ask box does.
 */
export function chatRequest(text, spec, from) {
  return { name: 'chat.send', context: { text, ...(from ? { from } : {}), ...(spec ? { spec } : {}) }, host: true };
}

/**
 * Whether the result of a send empties the draft: only when the message was accepted, and the draft still holds what was
 * sent, so that what was typed since stays.
 */
export const clearsDraft = (accepted, sent, draft) => accepted === true && draft === sent;
