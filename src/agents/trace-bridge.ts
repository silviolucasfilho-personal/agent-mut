// How a harness CLI reads traces: agent-mut keeps the Langfuse keys and does every read itself. For one step it
// listens on a Unix socket in a directory only its owner can open; `trace-server.ts`, the MCP server the harness
// starts, forwards the calls there and proves with the step's token that it may. One JSON object per line:
//   server  {"token": "..."}                 first, or the connection is dropped    agent-mut  {"ok": true}
//   server  {"listed": true}                 the harness asked for the tools
//   server  {"id": 1, "name": .., "input": ..}                                      agent-mut  {"id": 1, "result": {..}}

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toolDetail } from '../core/progress.ts';
import type { ToolResult } from './api-tools.ts';
import type { TraceTools } from './trace-tools.ts';

/** The longest path of a Unix socket that every system takes (macOS allows 104 bytes). */
const MAX_SOCKET_PATH = 100;
/** Longest line that is read from a connection; a call holds a few short filters. */
const MAX_LINE = 100_000;

/**
 * One trace read of a step, the same on the Anthropic API and on a CLI: the step's progress names the call (`request`
 * is its number) and the tools record its observation as they run it.
 */
export function callTraceTool(traces: Pick<TraceTools, 'execute'>, name: string, input: unknown, request: number, onProgress?: (detail: string) => void): Promise<ToolResult> {
  onProgress?.(toolDetail(request, name, input));
  return traces.execute(name, input);
}

export interface TraceBridge {
  readonly socketPath: string;
  readonly token: string;
  /** Whether the server of the step connected with the token and the harness asked it for its tools. */
  ready(): boolean;
  /** Closes the socket and removes its directory; calls that wait are not run and late results are dropped. */
  close(): Promise<void>;
}

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const sameToken = (given: unknown, token: string): boolean => {
  if (typeof given !== 'string') return false;
  const [a, b] = [Buffer.from(given), Buffer.from(token)];
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * Opens the socket of one step. `call` runs one tool call; calls run one at a time, in the order they arrived, so that
 * their records keep that order. `tmp` is where the private directory is made, unless the socket's path would be too long.
 */
export async function openTraceBridge(call: (name: string, input: unknown) => Promise<ToolResult>, tmp: string = tmpdir()): Promise<TraceBridge> {
  // `mkdtemp` adds six characters and creates the directory for its owner only.
  const base = Buffer.byteLength(join(tmp, 'am-XXXXXX', 's')) > MAX_SOCKET_PATH ? '/tmp' : tmp;
  const dir = await mkdtemp(join(base, 'am-'));
  const socketPath = join(dir, 's');
  const token = randomBytes(32).toString('hex');
  const connections = new Set<Socket>();
  let listed = false;
  let closed = false;
  let queue: Promise<void> = Promise.resolve();

  const serve = (socket: Socket): void => {
    connections.add(socket);
    let authenticated = false;
    let buffer = '';
    const send = (message: unknown): void => {
      if (!closed && !socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
    };
    const receive = (line: string): void => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        message = undefined;
      }
      if (!isPlain(message)) return void socket.destroy();
      if (!authenticated) {
        if (!sameToken(message.token, token)) return void socket.destroy();
        authenticated = true;
        return send({ ok: true });
      }
      if (message.listed === true) {
        listed = true;
        return;
      }
      const { id, name, input } = message;
      if (typeof name !== 'string') return void socket.destroy();
      queue = queue.then(async () => {
        if (closed) return;
        try {
          send({ id, result: await call(name, input) });
        } catch {
          socket.destroy();
        }
      });
    };
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (let end = buffer.indexOf('\n'); end >= 0 && !socket.destroyed; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        receive(line);
      }
      if (buffer.length > MAX_LINE) socket.destroy();
    });
    // A connection that breaks only ends itself.
    socket.on('error', () => {});
    socket.on('close', () => connections.delete(socket));
  };

  const server: Server = createServer(serve);
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const socket of connections) socket.destroy();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => resolve());
    });
    await chmod(socketPath, 0o600);
  } catch (error) {
    await close();
    throw error;
  }
  return { socketPath, token, ready: () => listed, close };
}
