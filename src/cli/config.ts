// `agent-mut config get | set`: the whole configuration as one JSON object, a path into it, and the plan of a change.
// A change is not written here: `plan` names the action that the web app sends for that part, so a change from the command
// line passes the same checks (the registry's, then the handler's) and is saved by the same code. `change.ts` runs it.

import { ACTIONS, inputRefusal } from '../agents/action-registry.ts';
import { harnessSetting } from '../agents/harness.ts';
import { effectiveBudgets, emptyRules, readChecks } from '../core/flow.ts';
import type { Store } from '../core/store.ts';
import { effectiveGuardrails } from '../guardrails/check.ts';

type Plain = Record<string, unknown>;

/** A name of a field that holds a secret; its value is never printed, only whether it is set. */
const SECRET_NAME = /secret|token|password|api[-_]?key|credential/i;
/** The shortest value that is looked for in the output as a known secret. */
const MIN_SECRET = 6;

const isObject = (value: unknown): value is Plain => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The environment variables that hold a secret. */
const secretVariables = (env: NodeJS.ProcessEnv): Array<[string, string]> =>
  Object.entries(env).flatMap(([name, value]) => (SECRET_NAME.test(name) && typeof value === 'string' && value !== '' ? [[name, value] as [string, string]] : []));

/** The configuration, with every secret only flagged: `settings.secrets` says whether each one is set. */
export function configOf(store: Store, env: NodeJS.ProcessEnv = process.env): Plain {
  const { flow } = store;
  const secrets: Plain = {};
  for (const name of ['ANTHROPIC_API_KEY', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'GH_TOKEN', 'GITHUB_TOKEN']) secrets[name] = { set: (env[name] ?? '') !== '' };
  const { active, flows } = store.flows();
  const config: Plain = {
    flow: {
      name: flow.name,
      active,
      // The rows as `flow.columns` takes them back.
      columns: flow.columns.map((column) => ({
        id: column.id,
        title: column.title,
        ...(column.agent ? { agent: column.agent } : {}),
        ...(column.wipLimit !== undefined ? { wip: column.wipLimit } : {}),
        closes: column.closes === true,
        ...(column.critics ? { critics: column.critics } : {}),
        ...(column.criticRounds !== undefined ? { criticRounds: column.criticRounds } : {}),
        // Shown only when off, so that a dry run of the switch has a difference to say.
        ...(column.active === false ? { active: false } : {}),
        // Shown only when a session works it, as `active` is; `config set` takes "agent" to set it back.
        ...(column.worker ? { worker: column.worker } : {}),
      })),
    },
    flows: [...new Set([active, ...Object.keys(flows)])].sort().map((id) => ({ id, ...(id === active ? { active: true } : {}) })),
    rules: flow.rules ?? emptyRules(),
    budgets: effectiveBudgets(flow),
    checks: readChecks({}, flow.checks),
    guardrails: effectiveGuardrails(flow.guardrails),
    agents: Object.fromEntries(
      store.agents().map((agent) => [
        agent.name,
        { description: agent.description, instructions: agent.instructions, tools: agent.tools, ...(agent.role ? { role: agent.role } : {}), ...(agent.external ? { external: true } : {}), ...(harnessSetting(agent) ? { harness: harnessSetting(agent) } : {}), ...(agent.model ? { model: agent.model } : {}), ...(agent.active === false ? { active: false } : {}) },
      ]),
    ),
    settings: { assistant: store.assistantSetting(), autoSync: store.autoSync, secrets },
  };
  return hideSecrets(config, env) as Plain;
}

/**
 * A copy of `value` that holds no secret: a scalar under a field named like a secret becomes `{ set: <whether it is set> }`,
 * and a value of a secret variable of `env`, wherever it appears in a text, becomes `[hidden]`.
 */
export function hideSecrets(value: unknown, env: NodeJS.ProcessEnv = process.env): unknown {
  const known = secretVariables(env).map(([, secret]) => secret).filter((secret) => secret.length >= MIN_SECRET);
  const clean = (item: unknown): unknown => {
    if (typeof item === 'string') return known.reduce((text, secret) => text.split(secret).join('[hidden]'), item);
    if (Array.isArray(item)) return item.map(clean);
    if (!isObject(item)) return item;
    return Object.fromEntries(
      Object.entries(item).map(([key, field]) => {
        if (SECRET_NAME.test(key) && !isObject(field) && !Array.isArray(field)) return [key, { set: field !== undefined && field !== null && field !== '' && field !== false }];
        return [key, clean(field)];
      }),
    );
  };
  return clean(value);
}

/** The part of the configuration at `path` (`budgets.spec`, `flow.columns[1].title`, or `flow.columns.1`); no path is all of it. */
export function lookup(config: Plain, path: string | undefined): { found: true; value: unknown } | { found: false; error: string } {
  const parts = (path ?? '').replace(/\[(\d+)\]/g, '.$1').split('.').filter((part) => part !== '');
  let value: unknown = config;
  let where = '';
  for (const part of parts) {
    const options = Array.isArray(value) ? value.map((_, index) => String(index)) : isObject(value) ? Object.keys(value) : [];
    const next = Array.isArray(value) ? value[Number(part)] : isObject(value) ? value[part] : undefined;
    if (next === undefined || !options.includes(part)) {
      return { found: false, error: `There is no "${part}" in ${where || 'the configuration'}. ${options.length > 0 ? `It has: ${options.join(', ')}.` : 'It holds a single value.'}` };
    }
    value = next;
    where = where ? `${where}.${part}` : part;
  }
  return { found: true, value };
}

/** The parts that `config set` changes, for the message of a refusal. */
export const SETTABLE = 'flow.columns, rules, budgets, checks, guardrails, agents.<name>, settings.assistant, flow.active';

/** The action of the web app that saves a part, the input to send it, and an example of the value. */
export interface Plan {
  name: string;
  input: Plain;
  example: unknown;
}

/**
 * What `config set <path> <json>` sends: the action that saves that part, with the value as its input. The value goes
 * through the registry's check, and the handler checks it again; a refusal says what was expected, with an example.
 */
export function plan(path: string, value: unknown): { plan: Plan } | { refusal: string } {
  const key = path.replace(/\[(\d+)\]/g, '.$1');
  const [first, second, ...rest] = key.split('.');
  let found: Plan | undefined;
  if (key === 'flow.columns') {
    // `config get` shows the agent as `agent`; the flow action reads `agentSel`.
    const rows = Array.isArray(value) ? value.map((row) => (isObject(row) && typeof row.agent === 'string' && row.agentSel === undefined ? { ...row, agentSel: [row.agent] } : row)) : value;
    found = { name: 'flow.save', input: { columns: rows, switches: true }, example: ACTIONS['flow.save']!.example.columns };
  } else if (key === 'flow.active') found = { name: 'flow.use', input: { id: value }, example: ACTIONS['flow.use']!.example.id };
  else if (key === 'rules') found = { name: 'rules.save', input: { rules: value }, example: ACTIONS['rules.save']!.example.rules };
  else if (key === 'budgets' || key === 'checks' || key === 'guardrails') {
    const name = key === 'budgets' ? 'budget.save' : `${key}.save`;
    found = { name, input: isObject(value) ? value : { [key]: value }, example: ACTIONS[name]!.example };
  } else if (first === 'agents' && second !== undefined && rest.length === 0) {
    const { name: _name, ...example } = ACTIONS['agent.save']!.example;
    // A value that holds only the switch needs no instructions: it is the switch action.
    if (isObject(value) && Object.keys(value).join() === 'active') found = { name: 'agent.switch', input: { ...value, name: second }, example: { active: false } };
    else found = { name: 'agent.save', input: isObject(value) ? { ...value, name: second, switches: true } : { agent: value }, example };
  } else if (key === 'settings.assistant') found = { name: 'settings.save', input: isObject(value) ? value : { settings: value }, example: ACTIONS['settings.save']!.example };
  if (!found) {
    return { refusal: `config set cannot change "${path}". It changes: ${SETTABLE}.` };
  }
  const refusal = inputRefusal(found.name, found.input);
  if (refusal) return { refusal: `config set ${path} was refused (${found.name}):\n${refusal.split('\n').slice(1).join('\n')}\nExpected a value like: ${JSON.stringify(found.example)}` };
  return { plan: found };
}

/** One change of the configuration: the path, and the value before and after (`undefined` when it was not there). */
export interface Difference {
  path: string;
  before?: unknown;
  after?: unknown;
}

/** The differences of two configurations, down to the value that changed. */
export function diffConfig(before: unknown, after: unknown, path = ''): Difference[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (isObject(before) && isObject(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => diffConfig(before[key], after[key], path ? `${path}.${key}` : key));
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    return Array.from({ length: Math.max(before.length, after.length) }, (_, index) => index).flatMap((index) => diffConfig(before[index], after[index], `${path}[${index}]`));
  }
  return [{ path, before, after }];
}

const show = (value: unknown): string => JSON.stringify(value) ?? 'nothing';

/** What the differences say in words, one line each. */
export function describeDifferences(differences: Difference[]): string[] {
  return differences.map(({ path, before, after }) =>
    before === undefined ? `adds ${path}: ${show(after)}` : after === undefined ? `removes ${path} (it was ${show(before)})` : `changes ${path} from ${show(before)} to ${show(after)}`,
  );
}

/** The differences as a diff: `- path: before` and `+ path: after`. */
export function diffLines(differences: Difference[]): string[] {
  return differences.flatMap(({ path, before, after }) => [...(before === undefined ? [] : [`- ${path}: ${show(before)}`]), ...(after === undefined ? [] : [`+ ${path}: ${show(after)}`])]);
}
