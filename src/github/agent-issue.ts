// The body of an agent's issue: the description and the instructions as Markdown, then the marker and a fenced `json`
// block with the structured settings. An agent is identified by its name, which the block carries as `id`.
// An issue without the marker has the old format: one JSON block with name, description, instructions, harness, model.

import { validateComponents } from '../a2ui/catalog.ts';
import type { Component } from '../a2ui/protocol.ts';
import { encodeJson } from '../core/local-paths.ts';
import { DEFAULT_HARNESS, harnessById, harnessSetting } from '../agents/harness.ts';
import { AGENT_NAME, TOOLS, normalizeTools } from '../core/store.ts';
import type { AgentDef, Tool } from '../core/store.ts';

export const AGENT_MARKER = '<!-- agent-mut:settings -->';

/** What an issue says about an agent. Tools, role and interface left out mean none; harness and model, nothing. */
export interface SharedAgent {
  /** The name in the first line. */
  name: string;
  /** The `id` of the block: the name that column connections use. Absent when it was removed by hand. */
  id?: string;
  description: string;
  instructions: string;
  /** `claude` for Claude Code. */
  harness?: string;
  /** The harnesses after `harness`, when the block gives a list. */
  fallbacks?: string[];
  model?: string;
  tools: Tool[];
  role?: 'critic';
  external?: true;
  interface?: Component[];
  /** The hash of the instructions last copied to Langfuse. */
  langfuseHash?: string;
}

export type ParsedAgentIssue =
  | { kind: 'old' }
  | { kind: 'valid'; agent: SharedAgent }
  | { kind: 'invalid'; reason: string; name?: string };

export function renderAgentIssue(agent: AgentDef): string {
  const tools = normalizeTools(agent.tools);
  const settings = {
    id: agent.name,
    // Always written: a change back to Claude Code has to reach the other machines.
    harness: harnessSetting(agent) ?? DEFAULT_HARNESS,
    ...(agent.model ? { model: agent.model } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(agent.role ? { role: agent.role } : {}),
    ...(agent.external ? { external: true } : {}),
    ...(agent.interface && agent.interface.length > 0 ? { interface: agent.interface } : {}),
    ...(agent.langfuseHash ? { langfuse: agent.langfuseHash } : {}),
  };
  return [
    `This issue shares the agent-mut agent **${agent.name}**: ${agent.description}`,
    '',
    '## Instructions',
    '',
    agent.instructions,
    '',
    AGENT_MARKER,
    '```json',
    encodeJson(settings, 2),
    '```',
  ].join('\n');
}

const INTRO = /^This issue shares the agent-mut agent \*\*([^*\n]+)\*\*:([\s\S]*?)\n## Instructions[ \t]*\n\n?([\s\S]*)$/;
const BLOCK = /\n\n?<!-- agent-mut:settings -->\n```json[ \t]*\n((?:(?!\n```)[\s\S])*)\n```$/;

/** A problem of one value of the block; its message is the reason the version is refused with. */
class Refused extends Error {}

const unsaid = (value: unknown): boolean => value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

function readSettings(raw: Record<string, unknown>): Omit<SharedAgent, 'name' | 'description' | 'instructions'> {
  const { id, harness, model, tools, role, external, interface: screen, langfuse } = raw;
  if (!unsaid(external) && typeof external !== 'boolean') throw new Refused(`external ${JSON.stringify(external)} is not true or false`);
  if (id !== undefined && (typeof id !== 'string' || !AGENT_NAME.test(id))) throw new Refused(`the id ${JSON.stringify(id)} is not an agent name`);
  // An id or a non-empty list of ids, each of them known and offered.
  const entries: unknown[] = unsaid(harness) ? [] : Array.isArray(harness) && harness.length > 0 ? harness : [harness];
  for (const entry of entries) {
    const known = typeof entry === 'string' ? harnessById(entry) : undefined;
    if (!known) throw new Refused(`unknown harness ${JSON.stringify(entry)}`);
    if (known.unavailable && external !== true) throw new Refused(`${known.name} is ${known.unavailable}`);
  }
  const [first, ...rest] = [...new Set(entries as string[])];
  if (!unsaid(model) && typeof model !== 'string') throw new Refused(`the model ${JSON.stringify(model)} is not a text`);

  if (!unsaid(tools) && !Array.isArray(tools)) throw new Refused('tools is not a list');
  const listed: unknown[] = Array.isArray(tools) ? tools : [];
  const unknown = listed.find((tool) => !TOOLS.includes(tool as Tool));
  if (unknown !== undefined) throw new Refused(`unknown tool ${JSON.stringify(unknown)}`);
  const granted = normalizeTools(listed);

  if (!unsaid(role) && role !== 'critic') throw new Refused(`unknown role ${JSON.stringify(role)}`);
  if (role === 'critic' && granted.some((tool) => tool !== 'read')) throw new Refused('a critic may only have the read tool');
  if (external === true && role === 'critic') throw new Refused('a critic cannot be external');
  if (external === true && granted.includes('review')) throw new Refused('an agent that only gives a verdict cannot be external');

  let components: Component[] | undefined;
  if (!unsaid(screen) && !(Array.isArray(screen) && screen.length === 0)) {
    const problems = validateComponents(screen, { requireRoot: true });
    if (problems.length > 0) throw new Refused(`the interface is not valid: ${problems.slice(0, 3).join('; ')}`);
    if ((screen as Component[]).some((component) => component.view !== undefined)) throw new Refused('the interface is not valid: it cannot have a view');
    components = screen as Component[];
  }

  return {
    id: id as string | undefined,
    harness: first,
    ...(rest.length > 0 ? { fallbacks: rest } : {}),
    model: unsaid(model) ? undefined : (model as string).trim(),
    tools: granted,
    role: role === 'critic' ? 'critic' : undefined,
    ...(external === true ? { external: true as const } : {}),
    interface: components,
    // Not a setting: a value that is no hash says nothing.
    ...(typeof langfuse === 'string' && /^[0-9a-f]{16}$/.test(langfuse) ? { langfuseHash: langfuse } : {}),
  };
}

/** The body of a valid agent issue with the hash of the copied instructions in its block, and nothing else changed. */
export function withCopiedHash(body: string, hash: string): string {
  const text = body.replace(/\r\n/g, '\n').trimEnd();
  const block = BLOCK.exec(text)!;
  const settings = { ...(JSON.parse(block[1]!) as object), langfuse: hash };
  return `${text.slice(0, block.index)}${block[0].slice(0, block[0].indexOf('```json'))}\`\`\`json\n${encodeJson(settings, 2)}\n\`\`\``;
}

export function parseAgentIssue(body: string): ParsedAgentIssue {
  const text = body.replace(/\r\n/g, '\n').trimEnd();
  const markers = text.split(AGENT_MARKER).length - 1;
  if (markers === 0) return { kind: 'old' };

  const name = /^This issue shares the agent-mut agent \*\*([^*\n]+)\*\*/.exec(text)?.[1];
  const invalid = (reason: string): ParsedAgentIssue => ({ kind: 'invalid', reason, ...(name && AGENT_NAME.test(name) ? { name } : {}) });
  if (markers > 1) return invalid(`the marker ${AGENT_MARKER} appears ${markers} times`);
  const block = BLOCK.exec(text);
  if (!block) return invalid(`the marker ${AGENT_MARKER} is not followed by the json block at the end of the issue`);
  const intro = INTRO.exec(text.slice(0, block.index));
  if (!intro || !AGENT_NAME.test(intro[1]!)) return invalid('the first line or the "## Instructions" heading is missing or changed');

  let raw: unknown;
  try {
    raw = JSON.parse(block[1]!);
  } catch {
    return invalid('the settings block is not valid JSON');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return invalid('the settings block is not a JSON object');
  try {
    const settings = readSettings(raw as Record<string, unknown>);
    return { kind: 'valid', agent: { name: intro[1]!, description: intro[2]!.trim(), instructions: intro[3]!, ...settings } };
  } catch (error) {
    if (error instanceof Refused) return invalid(error.message);
    throw error;
  }
}
