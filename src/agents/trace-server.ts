// The MCP server that a harness CLI starts for the step of an agent granted `traces`: MCP over stdio, one JSON-RPC
// message per line. It only forwards: it lists the two tools of `trace-definitions.ts` and sends each call over the
// step's socket to agent-mut (`trace-bridge.ts`), which reads Langfuse. It runs inside the harness's process tree, so
// it imports no configuration and no Langfuse code, and reads only the socket path and the token from its environment.

import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { TRACE_SERVER, TRACE_SOCKET_ENV, TRACE_TOKEN_ENV, TRACE_TOOLS } from './trace-definitions.ts';

/** The protocol versions answered as asked for; any other request gets the newest of them. */
const VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const LOST = 'The trace server is not connected to agent-mut.';

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const exit = (why: string): never => {
  process.stderr.write(`agent-mut trace server: ${why}\n`);
  process.exit(1);
};

const path = process.env[TRACE_SOCKET_ENV] || exit(`${TRACE_SOCKET_ENV} is not set`);
const token = process.env[TRACE_TOKEN_ENV] || exit(`${TRACE_TOKEN_ENV} is not set`);

interface Result {
  text: string;
  isError: boolean;
}

/** The calls that wait for agent-mut, by their number. */
const waiting = new Map<number, (result: Result) => void>();
let calls = 0;
let connected = false;

// Connected and authenticated before anything is answered: a server that cannot reach agent-mut fails at its start.
const socket = createConnection(path);
const toAgentMut = (message: unknown): void => void socket.write(`${JSON.stringify(message)}\n`);
await new Promise<void>((ready) => {
  socket.on('error', (error) => {
    if (!connected) exit(`cannot reach the socket: ${error.message}`);
  });
  socket.on('close', () => {
    if (!connected) exit('agent-mut refused the connection');
    connected = false;
    for (const answer of waiting.values()) answer({ text: LOST, isError: true });
    waiting.clear();
  });
  const replies = createInterface({ input: socket });
  // Node may repeat the socket's error here; the socket's own listeners answer it.
  replies.on('error', () => {});
  replies.on('line', (line) => {
    const message = JSON.parse(line) as { ok?: boolean; id?: number; result?: Result };
    if (message.ok) {
      connected = true;
      return ready();
    }
    waiting.get(message.id!)?.(message.result!);
    waiting.delete(message.id!);
  });
  toAgentMut({ token });
});

const send = (message: Record<string, unknown>): void => void process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

/** One call, forwarded; agent-mut's result goes back unchanged. */
const forward = (name: string, input: unknown): Promise<Result> =>
  new Promise((resolve) => {
    if (!connected) return resolve({ text: LOST, isError: true });
    const id = ++calls;
    waiting.set(id, resolve);
    toAgentMut({ id, name, input });
  });

const pending = new Set<Promise<void>>();

async function receive(line: string): Promise<void> {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: 'Parse error: the line is not JSON' } });
  }
  if (!isPlain(message)) return send({ id: null, error: { code: -32600, message: 'Invalid request: expected one JSON object' } });
  const { id, method } = message;
  // A notification gets no reply, and this server sends no request that could be answered.
  if (id === undefined || typeof method !== 'string') return;
  const params = isPlain(message.params) ? message.params : {};
  switch (method) {
    case 'initialize':
      return send({
        id,
        result: {
          protocolVersion: VERSIONS.includes(params.protocolVersion as string) ? params.protocolVersion : VERSIONS.at(-1),
          capabilities: { tools: {} },
          serverInfo: { name: TRACE_SERVER, version: '1' },
        },
      });
    case 'ping':
      return send({ id, result: {} });
    case 'tools/list':
      toAgentMut({ listed: true });
      return send({ id, result: { tools: TRACE_TOOLS.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.input_schema })) } });
    case 'tools/call': {
      const { name } = params;
      if (!TRACE_TOOLS.some((tool) => tool.name === name)) return send({ id, error: { code: -32602, message: 'unknown tool' } });
      const result = await forward(name as string, params.arguments ?? {});
      return send({ id, result: { content: [{ type: 'text', text: result.text }], isError: result.isError } });
    }
    default:
      return send({ id, error: { code: -32601, message: `unknown method: ${method}` } });
  }
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line.trim()) continue;
  const done: Promise<void> = receive(line).finally(() => pending.delete(done));
  pending.add(done);
}
await Promise.all(pending);
socket.end();
