// Where each coding harness keeps its MCP servers, and the entry that runs `agent-mut mcp serve` there. `mcp install`,
// `mcp uninstall` and `doctor` read this table. A harness of `HARNESSES` that is not in it has no known MCP
// configuration.

import { join } from 'node:path';
import { editJson } from './config-json.ts';
import { editToml, readToml } from './config-toml.ts';

export const SERVER_NAME = 'agent-mut';

/** The new text of a configuration file and what changed, with agent-mut's own entry only; or why it was not edited. */
export type Edit = { text: string; change: 'add' | 'replace' | 'remove' | 'none'; entry?: string } | { refusal: string };

/** The program an entry starts, and its arguments. */
export interface Launch {
  command: string;
  args: string[];
}

export interface McpHarness {
  /** Relative to the project. Left out when the harness has only the user file: its entry then names the project. */
  project?: string;
  /** Relative to the home directory. */
  user: string;
  /** Adds or replaces agent-mut's entry, which starts `launch`; removes it when `launch` is left out. */
  edit: (text: string | undefined, launch?: Launch) => Edit;
  /** What agent-mut's entry in a text that `edit` accepts starts; undefined when it names no command. */
  launchOf: (text: string) => Launch | undefined;
}

type Format = Pick<McpHarness, 'edit' | 'launchOf'>;

/** `command` is the program with `args` beside it, or the program and its arguments as one list. */
const json = (key: string, entry: (launch: Launch) => object): Format => ({
  edit: (text, launch) => editJson(text, key, SERVER_NAME, launch && entry(launch)),
  launchOf: (text) => {
    const found = (JSON.parse(text) as Record<string, Record<string, { command?: unknown; args?: unknown } | undefined> | undefined>)[key]?.[SERVER_NAME];
    const [command, ...args]: unknown[] = Array.isArray(found?.command) ? (found?.command as unknown[]) :[found?.command, ...(Array.isArray(found?.args) ? found.args : [])];
    return typeof command === 'string' && args.every((arg) => typeof arg === 'string') ? { command, args: args as string[] } : undefined;
  },
});
const mcpServers = json('mcpServers', ({ command, args }) => ({ command, args }));
const TABLE = ['mcp_servers', SERVER_NAME];

export const MCP_HARNESSES: Record<string, McpHarness> = {
  claude: { project: '.mcp.json', user: '.claude.json', ...mcpServers },
  codex: { user: join('.codex', 'config.toml'), edit: (text, launch) => editToml(text, TABLE, launch), launchOf: (text) => readToml(text, TABLE) },
  agy: { user: join('.gemini', 'config', 'mcp_config.json'), ...mcpServers },
  'cursor-agent': { project: join('.cursor', 'mcp.json'), user: join('.cursor', 'mcp.json'), ...mcpServers },
  opencode: {
    project: 'opencode.json',
    user: join('.config', 'opencode', 'opencode.json'),
    ...json('mcp', ({ command, args }) => ({ type: 'local', command: [command, ...args] })),
  },
};

/** The file of a harness, and the arguments of its entry: the project is named only in a user file written without `--global`. */
export function targetOf(harness: McpHarness, options: { cwd: string; home: string; global: boolean }): { path: string; args: string[] } {
  const inProject = !options.global && harness.project !== undefined;
  const path = inProject ? join(options.cwd, harness.project!) : join(options.home, harness.user);
  return { path, args: ['mcp', 'serve', ...(!options.global && !inProject ? ['--project', options.cwd] : [])] };
}
