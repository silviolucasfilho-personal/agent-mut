// The rules an agent follows when it changes the workspace, written once for the generated skill and the MCP server
// instructions, so that the two cannot drift apart. Each surface only says how it names a command or a tool.

/** How one surface names what the rules ask for. */
export interface RuleWords {
  /** What to read first, as the start of a sentence. */
  read: string;
  /** What shows the input of one action. */
  schema: string;
  /** How a change is tried without being made. */
  dryRun: string;
  /** What to use to make a change. */
  direct: string;
  /** What of this surface, besides the actions, costs a model call. */
  alsoCostly?: string;
}

export const SKILL_WORDS: RuleWords = {
  read: 'Run `agent-mut actions` and `agent-mut config get`',
  schema: '`agent-mut actions <name> --json`',
  dryRun: 'run it with `--dry-run`',
  direct: "`agent-mut act <action> '<json>'` and `agent-mut config set <path> <json>`",
  alsoCostly: '`agent-mut chat`',
};

export const MCP_WORDS: RuleWords = {
  read: 'Call `agent_mut_actions` and `agent_mut_config`',
  schema: '`agent_mut_actions` with a `name`',
  dryRun: 'call `agent_mut_act` with dry_run: true (archiving a spec is such a change)',
  direct: 'the `agent_mut_` tools, with `agent_mut_act` for any action',
};

/** The actions that call agent-mut's own model. */
const COSTLY = ['`chat.send`', '`assistant.prompt`', '`agent.draft`', '`screens.preview`'];

const either = (items: string[]): string => `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`;

/** The rules in order, each one line of Markdown that starts with its title. */
export function agentRules(words: RuleWords): string[] {
  const costly = either([...COSTLY, ...(words.alsoCostly ? [words.alsoCostly] : [])]);
  return [
    `**Read first.** ${words.read} before you change anything. ${words.schema} shows the input of one action as a schema with an example.`,
    `**Removals ask first.** Before a change that removes something (a column, an agent, a saved screen, a customization), ${words.dryRun}, show the user the result, and apply it only after the user says yes.`,
    '**Other changes are applied at once.** Do not ask for confirmation for a change that removes nothing and that the user asked for.',
    `**Prefer direct commands.** Use ${words.direct}. Do not use ${costly} for something you already understood: they cost a model call of agent-mut's own and may do something else than what was asked. They are for a question about the board, or when the user asks for them.`,
  ];
}

/** The rules as a numbered Markdown list. */
export const numberedRules = (words: RuleWords): string => agentRules(words).map((rule, index) => `${index + 1}. ${rule}`).join('\n');
