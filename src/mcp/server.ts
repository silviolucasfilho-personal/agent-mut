// The protocol of `agent-mut mcp serve`: MCP over stdio, one JSON-RPC 2.0 message per line, without a library. It
// answers `initialize`, `ping`, `tools/list` and `tools/call` and ignores notifications. Only protocol messages are
// written; a bad message gets a JSON-RPC error and the next one is answered.

import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import type { JsonObject } from '../a2ui/protocol.ts';
import { mcpOrigin } from '../core/activity.ts';
import { toolList } from './tools.ts';
import type { Tools } from './tools.ts';

/** The protocol versions answered as asked for; any other request gets the newest of them. */
const VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];

export const INSTRUCTIONS = [
  'agent-mut is a spec-driven workspace of this project: specs move across the columns of a board, agents work on them, and GitHub issues are how they are shared. Start with agent_mut_board; agent_mut_actions lists what agent_mut_act can do.',
  'Before anything is removed or archived, call agent_mut_act with dry_run: true, tell the person what would be removed, and go on only after the person says yes.',
  'The origin of a change is recorded: its line in the activity log says which harness made it over MCP.',
].join('\n');

const VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

class RpcError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** Serves until `input` ends or `stop` aborts, then waits for the answers and for the work that was started. */
export async function serveMcp(input: Readable, write: (line: string) => void, tools: Tools, stop?: AbortSignal): Promise<void> {
  let origin = mcpOrigin(undefined);
  const pending = new Set<Promise<void>>();
  const send = (message: Record<string, unknown>): void => write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const fail = (id: unknown, code: number, message: string): void => send({ id, error: { code, message } });

  /** The result of one request; a tool call is a promise, so that `ping` is answered while it runs. */
  const answer = (method: string, params: Record<string, unknown>): unknown => {
    switch (method) {
      case 'initialize':
        origin = mcpOrigin(isObject(params.clientInfo) ? params.clientInfo.name : undefined);
        // The origin is `mcp:<harness>`, with the client's name cleaned.
        tools.connected(origin.slice('mcp:'.length));
        return {
          protocolVersion: VERSIONS.includes(params.protocolVersion as string) ? params.protocolVersion : VERSIONS.at(-1),
          capabilities: { tools: {} },
          serverInfo: { name: 'agent-mut', version: VERSION },
          instructions: INSTRUCTIONS,
        };
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: toolList() };
      case 'tools/call': {
        const args = params.arguments ?? {};
        if (typeof params.name !== 'string' || !isObject(args)) throw new RpcError(-32602, 'tools/call needs a name and an object of arguments');
        const done = tools.call(params.name, args as JsonObject, origin);
        if (!done) throw new RpcError(-32602, `unknown tool: ${params.name}`);
        return done;
      }
      default:
        throw new RpcError(-32601, `unknown method: ${method}`);
    }
  };

  const receive = async (line: string): Promise<void> => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return fail(null, -32700, 'Parse error: the line is not JSON');
    }
    if (!isObject(message)) return fail(null, -32600, 'Invalid request: expected one JSON object');
    const { id, method, params } = message;
    // An answer to a request: this server sends none, so there is nothing to do with it.
    if (method === undefined && ('result' in message || 'error' in message)) return;
    if (typeof method !== 'string') return fail(id ?? null, -32600, 'Invalid request: no method');
    // A notification gets no reply.
    if (id === undefined) return;
    try {
      // `answer` runs before anything waits, so that changes are queued in the order received.
      send({ id, result: await answer(method, isObject(params) ? params : {}) });
    } catch (error) {
      fail(id, error instanceof RpcError ? error.code : -32603, error instanceof Error ? error.message : String(error));
    }
  };

  const lines = createInterface({ input, crlfDelay: Infinity });
  stop?.addEventListener('abort', () => lines.close(), { once: true });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const done = receive(line).finally(() => pending.delete(done));
    pending.add(done);
  }
  // No request follows: an inbox that waits for a message answers now.
  tools.inputClosed();
  await Promise.all(pending);
  await tools.idle();
  // Only now: a run that was still going kept the peer alive.
  tools.close();
}
