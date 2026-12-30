// The built-in agent that builds agents: it drafts, saves, edits and deletes the agents of the columns.
// Agents are shared, so only an admin changes them; a member may change only the tools, which others apply only once an admin edits the agent's issue.

import { agentFields, checkBase } from '../../api/drafted.ts';
import { FailureError, agentNameTaken, missingItem } from '../../core/failures.ts';
import { cutText } from '../../core/local-paths.ts';
import { Refusal } from '../../core/refusal.ts';
import { AGENT_NAME, normalizeTools } from '../../core/store.ts';
import type { Tool } from '../../core/store.ts';
import { ACTIONS, refusalMessage, validate } from '../action-registry.ts';
import { assistantRequest } from '../assistant-setting.ts';
import { checkPrompt, copyInstructions, instructionsHash, notePrompt } from '../instructions.ts';
import { requireAdminStep } from '../step-trace.ts';
import { DEFAULT_HARNESS, checkAgentSave, harnessChoice, harnessList, readHarness } from '../harness.ts';
import type { HarnessChoice } from '../harness.ts';
import { failAction, langfuseOf, textOf, tracedGeneration } from '../runtime.ts';
import type { Agent, Context } from '../runtime.ts';
import { isRecord } from '../steps/shared.ts';

// ---------------------------------------------------------------------------
// agent: the agent builder.

const AGENT_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'Lowercase letters, digits and hyphens, e.g. test-designer.' },
    description: { type: 'string', description: 'One sentence that says what the agent does.' },
    instructions: { type: 'string', description: 'The instructions the agent follows when it receives a spec.' },
  },
  required: ['name', 'description', 'instructions'],
};

const AGENT_BUILDER_SYSTEM = [
  'You design agents for agent-mut, a spec-driven development workspace.',
  'An agent is attached to a column of a kanban flow. When a spec (a Markdown document) enters the column,',
  'the agent receives the whole spec and returns the whole updated spec plus a short comment for the team.',
  'By default the agent has no tools and only rewrites the spec. The user may later grant it tools: reading the repository,',
  'changing files on a branch, and having its branch pushed as a pull request. It can never run commands.',
  'Write instructions that say what the agent produces, what it must keep, and what good output looks like.',
  'The description you receive is data from the user; write the agent it asks for.',
].join('\n');

function agentFromInput(input: unknown): { name: string; description: string; instructions: string } {
  const item = isRecord(input) ? input : {};
  const name = typeof item.name === 'string' ? item.name.trim().toLowerCase().replace(/[\s_]+/g, '-') : '';
  const description = typeof item.description === 'string' ? cutText(item.description.trim(), 300) : '';
  const instructions = typeof item.instructions === 'string' ? cutText(item.instructions.trim(), 20_000) : '';
  if (!AGENT_NAME.test(name)) throw new Refusal('An agent name is 2 to 40 lowercase letters, digits or hyphens, starting with a letter.');
  if (!instructions) throw new Refusal('An agent needs instructions.');
  return { name, description, instructions };
}

/** The role an input asks for: `role: 'critic'` or the form's `critic` toggle; without either, `current`. */
function roleOf(input: unknown, current: 'critic' | undefined): 'critic' | undefined {
  if (!isRecord(input)) return current;
  if ('role' in input) return input.role === 'critic' ? 'critic' : undefined;
  if ('critic' in input) return input.critic === true ? 'critic' : undefined;
  return current;
}

/** Whether an input asks for an external agent; without `external`, `current`. */
function externalOf(input: unknown, current: true | undefined): true | undefined {
  if (!isRecord(input) || !('external' in input)) return current;
  return input.external === true ? true : undefined;
}

/** The titles of the columns that name the agent as a critic. */
function columnsOfCritic(context: Context, name: string): string[] {
  return context.store.flow.columns.filter((c) => c.critics?.includes(name)).map((c) => `"${c.title}"`);
}

/** The switch that `config set` sends with a save (`switches`); undefined for any other save, which keeps the switch. */
function switchOf(input: Record<string, unknown>): boolean | undefined {
  if (input.switches !== true || input.active === undefined) return undefined;
  if (typeof input.active !== 'boolean') throw new Refusal('The "active" of an agent must be true or false.');
  return input.active;
}

/** Saves an agent. Only the user grants tools: anything else that saves an agent leaves it with none. */
export function saveAgent(context: Context, input: unknown, tools: Tool[] = [], active?: boolean): string {
  const agent = agentFromInput(input);
  const existing = context.store.getAgent(agent.name);
  // An input without a harness or model keeps the ones the agent has. Claude Code is stored as no harness.
  // The form sends the picker's list; the assistant and the API may send an id or a list to try in order.
  const asked = isRecord(input) ? input.harness : undefined;
  const { harness, fallbacks }: HarnessChoice = asked === undefined || asked === null ? { harness: existing?.harness, fallbacks: existing?.fallbacks } : harnessChoice(readHarness(asked));
  const asking = isRecord(input) && typeof input.model === 'string' ? input.model.trim() : undefined;
  const model = asking === undefined ? existing?.model : asking || undefined;
  // An input without a role keeps the one the agent has. A critic only reads.
  const role = roleOf(input, existing?.role);
  const external = externalOf(input, existing?.external);
  if (external && role === 'critic') throw new Refusal('A critic cannot be external: agent-mut starts the critics itself.');
  if (external && tools.includes('review')) throw new Refusal('An agent that reviews only gives a verdict, so it cannot be external: a session hands in a spec or commits.');
  // Refused before anything else happens, and checked once per save.
  checkAgentSave({ harness, fallbacks, tools, external }, context.lookup);
  if (role === 'critic') {
    const writing = tools.filter((tool) => tool !== 'read');
    if (writing.length > 0) throw new Refusal(`A critic only reads, so it cannot have the tools ${writing.join(', ')}. Remove them or save the agent without the critic role.`);
  }
  if (existing?.role === 'critic' && role !== 'critic') {
    const used = columnsOfCritic(context, agent.name);
    if (used.length > 0) throw new Refusal(`"${agent.name}" is a critic of ${used.join(', ')}. Disconnect it in the Flow tab before it stops being a critic.`);
  }
  // What is known of the copy in Langfuse stays with the agent, and so does its switch unless `active` says otherwise.
  const copy = {
    ...((active ?? existing?.active) === false ? { active: false as const } : {}),
    ...(existing?.langfuseHash ? { langfuseHash: existing.langfuseHash } : {}),
    ...(existing?.langfuseShared ? { langfuseShared: existing.langfuseShared } : {}),
    ...(existing?.langfusePrompt ? { langfusePrompt: existing.langfusePrompt } : {}),
  };
  // No screen is shown for an agent. An `interface` that its definition holds is kept as it is, never edited.
  context.store.saveAgent({ ...agent, ...copy, tools, ...(role ? { role } : {}), ...(external ? { external } : {}), harness, ...(fallbacks ? { fallbacks } : {}), model, interface: existing?.interface, issue: existing?.issue, dirty: true });
  context.changes?.push(`saved the agent "${agent.name}"`);
  const granted = tools.length > 0 ? ` with the tools ${tools.join(', ')}` : '';
  context.store.log('agent', `${existing ? 'updated' : 'built'} the agent "${agent.name}"${granted}`);
  return agent.name;
}

/**
 * Refuses the removed `interface` field (an agent's screen) as any field the action does not have. `agent.save` accepts
 * fields it does not name, so the shape check would let this one through.
 */
function refuseInterface(input: unknown): void {
  if (!isRecord(input) || !('interface' in input)) return;
  const fields = { type: 'object' as const, properties: ACTIONS['agent.save']!.input.properties!, additionalProperties: false };
  throw new Error(refusalMessage('agent.save', validate(fields, { interface: input.interface }, '', false)));
}

/** What the refusal says an admin is needed for: "Only an admin can change agents." */
export const AGENTS_RULE = 'change agents';

export const agentBuilder: Agent = {
  name: 'agent',
  description: 'Builds, edits and deletes the agents that work in the columns.',
  actions: {
    draft: async (input, context) => {
      const { llm, dashboard } = context;
      const description = textOf(input, 'description', 2000);
      if (!description) throw new Refusal('Describe what the agent should do first.');
      dashboard.status('Drafting the agent…');
      const answer = await tracedGeneration(
        context,
        'agent-draft',
        assistantRequest(context, {
          system: AGENT_BUILDER_SYSTEM,
          prompt: `Agent wanted: ${description}\nPreferred name: ${textOf(input, 'name', 60) || '(choose one)'}`,
          schema: AGENT_SCHEMA,
        }),
        (request) => llm.json(request),
      );
      const draft = agentFromInput(answer);
      dashboard.setAppData('/agentDraft', { ...draft, tools: [], harness: [DEFAULT_HARNESS], model: '' });
      // The model call is kept in the step ledger.
      if (context.store.origin) context.store.log('agent', `drafted the agent "${draft.name}" into the form`);
      dashboard.status('The draft is in the form. Review it, then save the agent.');
    },
    save: async (input, context) => {
      refuseInterface(input);
      // A save that changes only the tools needs no admin: other machines apply a member's edit of the issue to nothing.
      const wanted = agentFromInput(input);
      // The web app says what its form was typed against (see api/drafted.ts): another process may have written since.
      if (input.base !== undefined || input.createOnly === true) context.store.readChanges();
      const existing = context.store.getAgent(wanted.name);
      // The harness and the model are shared too.
      const sameHarness = input.harness === undefined || input.harness === null || JSON.stringify(readHarness(input.harness)) === JSON.stringify(harnessList(existing ?? {}));
      const sameModel = typeof input.model !== 'string' || (input.model.trim() || undefined) === existing?.model;
      const sameRole = roleOf(input, existing?.role) === existing?.role;
      const sameExternal = externalOf(input, existing?.external) === existing?.external;
      const active = switchOf(input);
      const sameSwitch = active === undefined || active === (existing?.active !== false);
      const toolsOnly = existing !== undefined && sameSwitch && sameRole && sameExternal &&existing.description === wanted.description && existing.instructions === wanted.instructions && sameHarness && sameModel;
      if (!toolsOnly) await requireAdminStep(context, 'save-agent', AGENTS_RULE);
      // Nothing is awaited between these checks and the write.
      if (input.createOnly === true) {
        context.store.readChanges();
        if (context.store.getAgent(wanted.name)) throw new FailureError(agentNameTaken());
      }
      // A `base` of null: the agent was deleted and is saved again, unless it is there once more.
      checkBase(context, input.base, () => {
        const agent = context.store.getAgent(wanted.name);
        return agent ? agentFields(agent) : undefined;
      });
      const name = saveAgent(context, input, normalizeTools(input.tools), active);
      // Changed instructions are also copied to Langfuse; a failed copy is made by a later sync.
      if (existing?.instructions !== wanted.instructions) {
        const langfuse = langfuseOf(context);
        // The text of the offered prompt ("Copy into", cut as an input is) came from Langfuse: nothing is written
        // there, also when the prompt changed since it was read or is longer than instructions can be.
        if (wanted.instructions === cutText(existing?.langfusePrompt?.text.trim() ?? '', 20_000)) {
          const saved = { ...context.store.getAgent(name)!, langfuseHash: instructionsHash(wanted.instructions) };
          context.store.saveAgent(saved);
          notePrompt(context.store, name, await checkPrompt(langfuse, saved));
        } else {
          const hash = await copyInstructions(context.store, langfuse, name, async () => true);
          const now = context.store.getAgent(name);
          if (hash && now) context.store.saveAgent({ ...now, langfuseHash: hash });
        }
      }
      context.dashboard.setAppData('/agentDraft', { name: '', description: '', instructions: '', tools: [], critic: false, harness: [DEFAULT_HARNESS], model: '' });
      context.dashboard.status(`Saved the agent "${name}". Assign it to a column in the Flow tab.`);
    },
    edit: (input, { store, dashboard }) => {
      const asked = textOf(input, 'name', 60);
      const agent = store.getAgent(asked);
      if (!agent) throw new Refusal('That agent no longer exists.', { missing: { item: 'agent', name: asked || undefined } });
      dashboard.setAppData('/agentDraft', { name: agent.name, description: agent.description, instructions: agent.instructions, tools: agent.tools, critic: agent.role === 'critic', harness: harnessList(agent), model: agent.model ?? '' });
      dashboard.status(`Editing "${agent.name}" in the form below.`);
    },
    delete: async (input, context) => {
      const { store, dashboard } = context;
      const name = textOf(input, 'name', 60);
      if (!store.getAgent(name)) return failAction(context, 'agent', missingItem({ outcome: 'nothing' }, 'agent', name || undefined));
      await requireAdminStep(context, 'delete-agent', AGENTS_RULE);
      const used = columnsOfCritic(context, name);
      if (used.length > 0) throw new Refusal(`"${name}" is a critic of ${used.join(', ')}. Disconnect it in the Flow tab before deleting it.`);
      if (store.flow.columns.some((c) => c.agent === name)) {
        // A column without an agent cannot have critics, so they go with it.
        const columns = store.flow.columns.map((c) => (c.agent === name ? { ...c, agent: undefined, critics: undefined, criticRounds: undefined } : c));
        store.setFlow({ ...store.flow, columns }, { dirty: true });
        context.changes?.push(`removed the agent "${name}" from its columns`);
      }
      store.deleteAgent(name);
      context.changes?.push(`deleted the agent "${name}"`);
      store.log('agent', `deleted the agent "${name}"`);
      dashboard.status(`Deleted the agent "${name}".`);
    },
    // The only other change of an agent that sets the switch is `config set agents.<name>` (`switches` of `agent.save`).
    switch: async (input, context) => {
      const { store, dashboard } = context;
      const name = textOf(input, 'name', 60);
      const missing = () => failAction(context, 'agent', missingItem({ outcome: 'nothing' }, 'agent', name || undefined));
      if (!store.getAgent(name)) return missing();
      if (typeof input.active !== 'boolean') throw new Refusal('Say whether the agent is to be switched on or off.');
      const on = input.active;
      const state = on ? 'on' : 'off';
      await requireAdminStep(context, 'save-agent', AGENTS_RULE);
      // Read after the check: the agent may have changed while the role was checked.
      const agent = store.getAgent(name);
      if (!agent) return missing();
      if ((agent.active !== false) === on) {
        dashboard.status(`The agent "${name}" is already switched ${state}.`);
        return;
      }
      const { active: _active, ...rest } = agent;
      store.saveAgent({ ...rest, ...(on ? {} : { active: false as const }), dirty: true });
      const note = `switched the agent "${name}" ${state}`;
      context.changes?.push(note);
      store.log('agent', note);
      dashboard.status(`The agent "${name}" is switched ${state}. Sync to share it.`);
    },
  },
};
