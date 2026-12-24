// Where each coding harness keeps its MCP servers, and the entry that runs `agent-mut mcp serve` there. `mcp install`,
// `mcp uninstall` and `doctor` read this table. A harness of `HARNESSES` that is not in it has no known MCP
// configuration.

import { join } from 'node:path';
import { editJson } from './config-json.ts';
import { editToml } from './config-toml.ts';

export const SERVER_NAME = 'agent-mut';

/** The new text of a configuration file and what changed, with agent-mut's own entry only; or why it was not edited. */
export type Edit = { text: string; change: 'add' | 'replace' | 'remove' | 'none'; entry?: string } | { refusal: string };

export interface McpHarness {
  /** Relative to the project. Left out when the harness has only the user file: its entry then names the project. */
  project?: string;
  /** Relative to the home directory. */
  user: string;
  /** Adds or replaces agent-mut's entry, run with `args`; removes it when `args` is left out. */
  edit: (text: string | undefined, args?: string[]) => Edit;
}

const json = (key: string, entry: (args: string[]) => object): McpHarness['edit'] => (text, args) => editJson(text, key, SERVER_NAME, args && entry(args));
const mcpServers = json('mcpServers', (args) => ({ command: SERVER_NAME, args }));

export const MCP_HARNESSES: Record<string, McpHarness> = {
  claude: { project: '.mcp.json', user: '.claude.json', edit: mcpServers },
  codex: { user: join('.codex', 'config.toml'), edit: (text, args) => editToml(text, ['mcp_servers', SERVER_NAME], args && { command: SERVER_NAME, args }) },
  agy: { user: join('.gemini', 'config', 'mcp_config.json'), edit: mcpServers },
  'cursor-agent': { project: join('.cursor', 'mcp.json'), user: join('.cursor', 'mcp.json'), edit: mcpServers },
  opencode: {
    project: 'opencode.json',
    user: join('.config', 'opencode', 'opencode.json'),
    edit: json('mcp', (args) => ({ type: 'local', command: [SERVER_NAME, ...args] })),
  },
};

/** The file of a harness, and the arguments of its entry: the project is named only in a user file written without `--global`. */
export function targetOf(harness: McpHarness, options: { cwd: string; home: string; global: boolean }): { path: string; args: string[] } {
  const inProject = !options.global && harness.project !== undefined;
  const path = inProject ? join(options.cwd, harness.project!) : join(options.home, harness.user);
  return { path, args: ['mcp', 'serve', ...(!options.global && !inProject ? ['--project', options.cwd] : [])] };
}
