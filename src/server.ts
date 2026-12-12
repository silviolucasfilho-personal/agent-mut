// Local HTTP server. A2UI messages go to the renderer as server-sent events (one
// JSON message per event); the renderer posts user actions back.

import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { catalogDocument } from './a2ui/catalog.ts';
import type { ServerMessage } from './a2ui/protocol.ts';
import { Surfaces } from './a2ui/surfaces.ts';
import { builtinAgents } from './agents/builtin.ts';
import { Dashboard } from './agents/dashboard.ts';
import type { Llm } from './agents/llm.ts';
import { Runtime } from './agents/runtime.ts';
import type { Store } from './core/store.ts';
import type { GitHub } from './github/gh.ts';

const WEB_DIR = join(import.meta.dirname, '..', 'web');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const MAX_BODY = 1_000_000;

export interface App {
  server: Server;
  runtime: Runtime;
  surfaces: Surfaces;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
      if (body.length > MAX_BODY) {
        reject(new Error('Request body is too large.'));
        request.destroy();
      }
    });
    request.on('end', () => resolve(body));
    request.on('error', reject);
  });
}

function send(response: ServerResponse, status: number, body: string, type = 'application/json'): void {
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(body);
}

export function createApp(options: { store: Store; llm: Llm; github: GitHub | undefined }): App {
  const { store, llm, github } = options;
  const surfaces = new Surfaces();
  const info = `${github ? github.repo : 'local only (no GitHub repository)'} · model: ${llm.name}`;
  const dashboard = new Dashboard(store, surfaces, info);
  const runtime = new Runtime({ store, surfaces, dashboard, llm, github }, builtinAgents);
  dashboard.start();

  const clients = new Set<ServerResponse>();
  const write = (response: ServerResponse, message: ServerMessage): void => {
    response.write(`data: ${JSON.stringify(message)}\n\n`);
  };
  surfaces.on('message', (message: ServerMessage) => {
    for (const client of clients) write(client, message);
  });

  // The server acts on GitHub and runs the model for whoever can post to it, so it
  // only answers requests addressed to this machine: a web page elsewhere cannot
  // reach it through DNS rebinding (Host) or a cross-site form or fetch (Origin).
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const port = request.socket.localPort;
      const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
      const allowedOrigins = allowedHosts.map((host) => `http://${host}`);
      if (!allowedHosts.includes(request.headers.host ?? '')) return send(response, 403, '{"error":"forbidden host"}');

      if (request.method === 'GET' && url.pathname === '/a2ui/stream') {
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        response.write('retry: 1000\n\n');
        for (const message of surfaces.snapshot()) write(response, message);
        clients.add(response);
        request.on('close', () => clients.delete(response));
        return;
      }

      if (request.method === 'GET' && url.pathname === '/a2ui/catalog.json') {
        return send(response, 200, JSON.stringify(catalogDocument(), null, 2));
      }

      if (request.method === 'POST' && url.pathname === '/a2ui/message') {
        const origin = request.headers.origin;
        if (origin !== undefined && !allowedOrigins.includes(origin)) return send(response, 403, '{"error":"forbidden origin"}');
        if (!(request.headers['content-type'] ?? '').startsWith('application/json')) {
          return send(response, 415, '{"error":"content-type must be application/json"}');
        }
        let message: { action?: { name?: unknown; context?: unknown }; error?: { message?: unknown } };
        try {
          message = JSON.parse(await readBody(request));
        } catch {
          return send(response, 400, '{"error":"invalid JSON"}');
        }
        if (message?.error) {
          store.log('renderer', `reported an error: ${String(message.error.message).slice(0, 300)}`);
          return send(response, 202, '{}');
        }
        const action = message?.action;
        if (!action || typeof action.name !== 'string') return send(response, 400, '{"error":"expected an A2UI action"}');
        const context = action.context !== null && typeof action.context === 'object' && !Array.isArray(action.context) ? action.context : {};
        // Answer at once; the agents report through the surfaces.
        send(response, 202, '{}');
        void runtime.dispatch({ name: action.name, context: context as never });
        return;
      }

      if (request.method === 'GET') {
        const relative = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        const file = normalize(join(WEB_DIR, relative));
        if (!file.startsWith(WEB_DIR + sep)) return send(response, 404, 'Not found', 'text/plain');
        try {
          return send(response, 200, await readFile(file, 'utf8'), TYPES[extname(file)] ?? 'application/octet-stream');
        } catch {
          return send(response, 404, 'Not found', 'text/plain');
        }
      }

      send(response, 405, '{"error":"method not allowed"}');
    })().catch(() => {
      if (!response.headersSent) send(response, 500, '{"error":"internal error"}');
    });
  });

  server.on('close', () => {
    for (const client of clients) client.end();
  });

  return { server, runtime, surfaces };
}
