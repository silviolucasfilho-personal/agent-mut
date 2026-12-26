// `agent-mut chat`: the conversation of the chat panel, in the terminal. One message (from the arguments or piped
// stdin) is sent and its answer printed as Markdown; on a terminal without a message, a loop reads one line after
// the other. Like `act`, it goes through the workspace running for the project when there is one, so that the
// browser's panel shows the same conversation, and works on the files in `.agent-mut/` otherwise.

import { createInterface } from 'node:readline';
import type { JsonObject } from '../a2ui/protocol.ts';
import { CHAT_STOPPED } from '../agents/chat.ts';
import { APP_SURFACE, CHAT_STOPPED_MARK } from '../agents/dashboard.ts';
import { Store } from '../core/store.ts';
import type { ChatMessage, ChatSummary } from '../core/store.ts';
import { createApp, runAndReport } from '../server.ts';
import type { App } from '../server.ts';
import type { CommandContext } from './commands.ts';
import { anthropicApi } from './connect.ts';
import { refuse } from './report.ts';
import { unexpectedFailure } from '../core/failures.ts';
import { liveSnapshot, postAction, stdinText } from './live.ts';

export const CHAT_USAGE = 'Usage: agent-mut chat [--new] [<message>]  (the message may be piped on stdin; on a terminal without one, a conversation starts)\n';
/** What `/help` prints in the loop. */
export const LOOP_HELP = ['/new   start a new conversation', '/history  list the earlier conversations', '/help  list these commands', '/exit  end the chat (so does the end of input)'].join('\n');
export const NEW_CONVERSATION = 'A new conversation has started.';
/** The earlier messages the loop prints when it starts. */
export const HISTORY = 6;

/** An answer of the chat: its index in the conversation, as `chat.accept` names it, and what the panel shows under it. */
export interface ChatAnswer {
  message: number;
  reply: string;
  read: string[];
  /** `change` is set on a proposal that changes the workspace (flow, spec, agent): it has a state, and Apply runs it. */
  proposals: Array<{ title: string; body: string; change?: { state: string; result?: string } }>;
  /** The title of the screen it rendered; absent when it has none. The command line never opens it. */
  screen?: string;
  /** The name of the saved screen it opened instead of making one; absent otherwise. */
  opened?: string;
}

/** What the command needs from the chat. A refusal or failure is thrown with its reason. */
export interface ChatClient {
  /** `onStep` is told the current step ("Reading spec #92…") while the answer is prepared, when the client can see it. */
  send(text: string, onStep?: (step: string) => void): Promise<ChatAnswer>;
  newConversation(): Promise<void>;
  /** The newest `count` messages of the current conversation, oldest first. */
  history(count: number): Promise<ChatMessage[]>;
  /** The stored conversations, newest first (the History list). */
  conversations?(): Promise<ChatSummary[]>;
}

/** How a client reaches the chat: runs one of its actions (throwing the refusal) and reads the current conversation. */
interface ChatTransport {
  act(name: string, context: JsonObject): Promise<void>;
  /** Calls `listener` with the step of the running answer each time it changes; returns how to stop listening. Absent when it cannot be seen. */
  watchSteps?(listener: (step: string) => void): () => void;
  messages(): ChatMessage[];
  conversations(): ChatSummary[];
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** An answer that is a failure message, which Try again can send again. */
class FailedAnswer extends Error {}

/**
 * What a message that got no answer prints, as the chat panel shows it: "Stopped" for an answer the user stopped, the
 * failure message and the Try again button with the action that is its press for a `failed` one, else the reason (a
 * refusal such as "Type a message." has nothing to try again). Nothing is sent again by itself.
 */
export function formatFailure(reason: string, failed = false): string {
  if (reason === CHAT_STOPPED) return CHAT_STOPPED_MARK;
  return failed ? `${reason}\n[Try again → \`agent-mut act chat.retry\`]` : reason;
}

const failureText = (error: unknown): string => formatFailure(reasonOf(error), error instanceof FailedAnswer);

/** Throws the reason of a status line that is a refusal (`⚠ …`), or that says the answer was stopped. */
function throwRefusal(status: string | null | undefined): void {
  if (status?.startsWith('⚠')) throw new Error(status.replace(/^⚠\s*/, ''));
  if (status === CHAT_STOPPED) throw new Error(CHAT_STOPPED);
}

function clientOf(transport: ChatTransport): ChatClient {
  return {
    send: async (text, onStep) => {
      const unwatch = onStep ? transport.watchSteps?.(onStep) : undefined;
      try {
        await transport.act('chat.send', { text });
      } catch (error) {
        const last = transport.messages().at(-1);
        // The reason is the last failure of the stored message, which may hold an earlier one (a refused Customize change).
        throw last?.failed && last.text.endsWith(reasonOf(error)) ? new FailedAnswer(last.text) : error;
      } finally {
        unwatch?.();
      }
      const messages = transport.messages();
      const message = messages.length - 1;
      const answer = messages[message];
      if (answer?.failed) throw new FailedAnswer(answer.text);
      if (!answer || answer.role !== 'assistant') throw new Error(unexpectedFailure({ outcome: 'unknown' }).text);
      return {
        message,
        reply: answer.text,
        read: answer.read ?? [],
        proposals: (answer.proposals ?? []).map(({ title, body, operation, state, result }) => ({
          title,
          body,
          ...(operation ? { change: { state, ...(result ? { result } : {}) } } : {}),
        })),
        ...(answer.screen ? { screen: answer.screen.title } : {}),
        ...(answer.opened ? { opened: answer.opened.name } : {}),
      };
    },
    newConversation: () => transport.act('chat.new', {}),
    history: async (count) => (count > 0 ? transport.messages().slice(-count) : []),
    conversations: async () => transport.conversations(),
  };
}

/** The chat of a workspace in this process, on the files in `.agent-mut/`. */
export function localChat(app: App): ChatClient {
  return clientOf({
    act: async (name, context) => throwRefusal((await runAndReport(app.runtime, { name, context: context as never })).status),
    messages: () => app.runtime.context.store.chatMessages(),
    conversations: () => app.runtime.context.store.chatList(),
    watchSteps: (listener) => {
      const { store } = app.runtime.context;
      let last = '';
      const onChange = () => {
        const run = store.chatRun;
        if (run?.state === 'running' && run.step !== last) {
          last = run.step;
          listener(run.step);
        }
      };
      store.on('change', onChange);
      return () => store.off('change', onChange);
    },
  });
}

/** The line that tells the current step, and what stops the answer. */
export const stepLine = (step: string): string => `Working: ${step}…`;
export const STOP_HINT = '[Stop → Ctrl-C]';

/** Prints the step line on `errorOutput` for each step, with the Stop hint under the first. */
function stepPrinter(errorOutput: NodeJS.WritableStream): (step: string) => void {
  let first = true;
  return (step) => {
    errorOutput.write(`${stepLine(step)}${first ? `\n${STOP_HINT}` : ''}\n`);
    first = false;
  };
}

/** The chat of the workspace running for `projectDir` on `port`. */
export function workspaceChat(port: number, projectDir: string): ChatClient {
  return clientOf({
    act: async (name, context) => {
      const { report, error } = await postAction(port, APP_SURFACE, name, context);
      if (!report) throw new Error(error ?? 'The workspace did not answer.');
      throwRefusal(report.status);
    },
    // The workspace writes each message to `.agent-mut/chats/` before it reports the action, so the files hold the answer.
    messages: () => new Store(projectDir).chatMessages(),
    conversations: () => new Store(projectDir).chatList(),
  });
}

/** The History list as text, newest first: each conversation's date, first message and the command that reopens it. */
export function formatConversations(list: ChatSummary[]): string {
  if (list.length === 0) return 'No earlier conversations.';
  return list.map((chat) => `${chat.time.slice(0, 16).replace('T', ' ')}  ${chat.first.replace(/\s+/g, ' ').trim().slice(0, 80)}\n  Open: \`agent-mut act chat.reopen '${JSON.stringify({ id: chat.id })}'\`  Delete: \`agent-mut act chat.delete '${JSON.stringify({ id: chat.id })}'\``).join('\n');
}

/**
 * An answer as Markdown: the reply, "Read: …" when something was looked up, "Screen: <title>" when it rendered a
 * screen, then each proposal with the command that adds it.
 */
export function formatAnswer(answer: ChatAnswer): string {
  const parts = [answer.reply];
  if (answer.read.length > 0) parts.push(`Read: ${answer.read.join(', ')}`);
  if (answer.screen !== undefined) parts.push(`Screen: ${answer.screen}`);
  if (answer.opened !== undefined) parts.push(`Saved screen: ${answer.opened}`);
  answer.proposals.forEach((proposal, index) => {
    const context = JSON.stringify({ message: answer.message, proposal: index });
    if (proposal.change) {
      const { state, result } = proposal.change;
      const next = state === 'open' ? `\n\nApply it: \`agent-mut act chat.accept '${context}'\`` : '';
      parts.push(`### Proposal ${index + 1}: ${proposal.title}\n\n${proposal.body}\n\nState: ${state}${result ? ` (${result})` : ''}${next}`);
      return;
    }
    parts.push(`### Proposal ${index + 1}: ${proposal.title}\n\n${proposal.body}\n\nAdd it: \`agent-mut act chat.accept '${context}'\``);
  });
  return parts.join('\n\n');
}

/** Sends one message (into a new conversation when `fresh`) and prints the answer; 0, or 1 with the reason on `errorOutput`. */
export async function sendOnce(client: ChatClient, text: string, options: { fresh?: boolean; steps?: boolean }, output: NodeJS.WritableStream, errorOutput: NodeJS.WritableStream): Promise<number> {
  try {
    if (options.fresh) await client.newConversation();
    output.write(`${formatAnswer(await client.send(text, options.steps ? stepPrinter(errorOutput) : undefined))}\n`);
    return 0;
  } catch (error) {
    errorOutput.write(`${failureText(error)}\n`);
    return 1;
  }
}

/**
 * The conversation in a terminal: prints the newest messages (none when `fresh` starts a new conversation), then
 * reads a line, sends it and prints the answer, until the end of input or `/exit`. `/new` and `/help` are handled
 * here; other lines that start with `/` and empty lines are not sent. A failing message prints its reason on
 * `errorOutput` and the loop goes on. Returns 0.
 */
export async function runChatLoop(
  client: ChatClient,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  errorOutput: NodeJS.WritableStream,
  options: { fresh?: boolean; steps?: boolean } = {},
): Promise<number> {
  try {
    if (options.fresh) {
      await client.newConversation();
      output.write(`${NEW_CONVERSATION}\n\n`);
    } else {
      for (const message of await client.history(HISTORY)) output.write(`${message.role}: ${message.text}${message.screen ? `\nScreen: ${message.screen.title}` : ''}\n\n`);
    }
  } catch (error) {
    errorOutput.write(`${reasonOf(error)}\n`);
    return 1;
  }
  output.write('Type a message, or /help.\n');
  const lines = createInterface({ input, output, prompt: '> ' });
  // Lines typed while an answer is awaited wait in this queue.
  const queue: string[] = [];
  let closed = false;
  let wake: () => void = () => {};
  lines.on('line', (line: string) => {
    queue.push(line);
    wake();
  });
  lines.on('close', () => {
    closed = true;
    wake();
  });
  // Ctrl-C ends the conversation like the end of input.
  lines.on('SIGINT', () => lines.close());
  const next = async (): Promise<string | undefined> => {
    while (queue.length === 0 && !closed) {
      await new Promise<void>((resolve) => {
        wake = () => resolve();
      });
    }
    return queue.shift();
  };
  for (;;) {
    if (!closed) lines.prompt();
    const line = await next();
    if (line === undefined) break;
    const text = line.trim();
    if (text === '') continue;
    if (text === '/exit') break;
    if (text === '/help') {
      output.write(`${LOOP_HELP}\n`);
      continue;
    }
    if (text === '/new') {
      try {
        await client.newConversation();
        output.write(`${NEW_CONVERSATION}\n`);
      } catch (error) {
        errorOutput.write(`${reasonOf(error)}\n`);
      }
      continue;
    }
    if (text === '/history') {
      try {
        output.write(`${formatConversations((await client.conversations?.()) ?? [])}\n`);
      } catch (error) {
        errorOutput.write(`${reasonOf(error)}\n`);
      }
      continue;
    }
    if (text.startsWith('/')) {
      output.write(`Unknown command ${text}. Type /help for the commands.\n`);
      continue;
    }
    try {
      output.write(`${formatAnswer(await client.send(text, options.steps ? stepPrinter(errorOutput) : undefined))}\n\n`);
    } catch (error) {
      errorOutput.write(`${failureText(error)}\n`);
    }
  }
  if (!closed) lines.close();
  return 0;
}

export async function chat(ctx: CommandContext): Promise<number> {
  const { values, positionals, port, store, github, langfuse, newLlm } = ctx;
  const terminal = process.stdin.isTTY === true;
  // A message argument wins: stdin is then not read.
  let text = positionals.slice(1).join(' ').trim();
  if (!text && !terminal) text = await stdinText();
  if (!text && !terminal) return refuse(undefined, { help: CHAT_USAGE });
  const client = (await liveSnapshot(port, store.projectDir))
    ? workspaceChat(port, store.projectDir)
    : localChat(createApp({ store, llm: newLlm(values.model), apiKeySet: anthropicApi !== undefined, github, langfuse }));
  const fresh = values.new === true;
  // The step line goes to stderr, and only to a terminal: a pipe or a file keeps just the answer and the failure.
  const steps = process.stderr.isTTY === true;
  if (!text) return await runChatLoop(client, process.stdin, process.stdout, process.stderr, { fresh, steps });
  return await sendOnce(client, text, { fresh, steps }, process.stdout, process.stderr);
}
