#!/usr/bin/env node
// agent-mut command line.

import { parseArgs } from 'node:util';
import { ClaudeCli } from '../src/agents/llm.ts';
import { Store } from '../src/core/store.ts';
import { GhCli } from '../src/github/gh.ts';
import type { GitHub } from '../src/github/gh.ts';
import { describeReport, syncAll } from '../src/github/sync.ts';
import { createApp } from '../src/server.ts';

const HELP = `agent-mut - spec-driven flows on GitHub issues, with agent-generated interfaces

Usage:
  agent-mut [serve]              Start the local workspace and print its address
  agent-mut sync                 Share and pull specs, the flow and the agents through GitHub issues
  agent-mut spec new <title>     Create a spec in the first column (reads the body from stdin when piped)
  agent-mut status               Print the board

Options:
  --port <number>    Port for serve (default 4747)
  --repo <owner/name>  GitHub repository (default: the repository of the current directory)
  --no-github        Work without GitHub
  --model <name>     Model for the agents (default: sonnet, or $AGENT_MUT_MODEL)
  -h, --help         Show this help
`;

async function connect(store: Store, repoOption: string | undefined, enabled: boolean): Promise<GitHub | undefined> {
  if (!enabled) return undefined;
  const repo = repoOption ?? (await GhCli.detectRepo(process.cwd())) ?? store.repo;
  if (!repo) return undefined;
  if (repo !== store.repo) store.setRepo(repo);
  return new GhCli(repo);
}

async function stdinText(): Promise<string> {
  if (process.stdin.isTTY) return '';
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text.trim();
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: 'string', default: '4747' },
      repo: { type: 'string' },
      'no-github': { type: 'boolean', default: false },
      model: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const command = positionals[0] ?? 'serve';
  const store = new Store(process.cwd());
  const github = await connect(store, values.repo, !values['no-github']);

  switch (command) {
    case 'serve': {
      const port = Number(values.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        process.stderr.write(`Invalid port: ${values.port}\n`);
        return 2;
      }
      const app = createApp({ store, llm: new ClaudeCli(values.model), github });
      app.server.on('error', (error: NodeJS.ErrnoException) => {
        const reason = error.code === 'EADDRINUSE' ? `port ${port} is already in use; choose another with --port` : error.message;
        process.stderr.write(`agent-mut could not start: ${reason}\n`);
        process.exit(1);
      });
      // Loopback only: the workspace is for this machine.
      app.server.listen(port, '127.0.0.1', () => {
        process.stdout.write(`agent-mut is running at http://127.0.0.1:${port}\n`);
        process.stdout.write(github ? `Sharing through issues of ${github.repo}\n` : 'No GitHub repository found: working locally\n');
      });
      return await new Promise<number>(() => {});
    }
    case 'sync': {
      if (!github) {
        process.stderr.write('No GitHub repository was found. Run inside a repository that `gh` can reach, or pass --repo.\n');
        return 1;
      }
      const report = await syncAll(store, github);
      process.stdout.write(`${describeReport(report)}\n`);
      return report.notes.length > 0 ? 1 : 0;
    }
    case 'spec': {
      const title = positionals.slice(2).join(' ').trim();
      if (positionals[1] !== 'new' || !title) {
        process.stderr.write('Usage: agent-mut spec new <title>\n');
        return 2;
      }
      const spec = store.createSpec({ title, body: await stdinText() });
      process.stdout.write(`Created ${spec.id} "${spec.title}" in ${store.flow.columns[0]!.title}. Run \`agent-mut sync\` to share it.\n`);
      return 0;
    }
    case 'status': {
      for (const column of store.flow.columns) {
        const specs = store.specs().filter((spec) => spec.column === column.id);
        process.stdout.write(`${column.title}${column.agent ? ` (${column.agent})` : ''}: ${specs.length}\n`);
        for (const spec of specs) {
          process.stdout.write(`  ${spec.issue === undefined ? 'local' : `#${spec.issue}`}  ${spec.title}${spec.dirty ? '  [not shared]' : ''}\n`);
        }
      }
      return 0;
    }
    default:
      process.stderr.write(`Unknown command: ${command}\n\n${HELP}`);
      return 2;
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`agent-mut failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
