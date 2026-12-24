// The fakes of the doctor checks, shared by `doctor.test.ts` and `doctor-panel.test.ts`: a store, the state files and
// a healthy machine, so that no check starts a program, reaches the network or touches the disk.

import type { DoctorDeps, StateReader } from '../src/cli/doctor.ts';
import type { Checks, Flow } from '../src/core/flow.ts';
import type { AgentDef, AssistantSetting, Tool } from '../src/core/store.ts';

export const agent = (name: string, tools: Tool[] = [], harness?: string): AgentDef => ({ name, description: '', instructions: '', tools, harness, dirty: false });
export const team = (): AgentDef[] => [agent('builder', ['read', 'edit', 'run', 'publish']), agent('reviewer', ['read', 'review', 'merge'])];
export const CHECKS: Checks = { install: [], commands: [['npm', 'test']], timeoutSeconds: 600 };

/** Backlog, one column per agent, Done. */
export const flowWith = (agents: AgentDef[], checks?: Checks): Flow => ({
  name: 'Test',
  columns: [{ id: 'backlog', title: 'Backlog' }, ...agents.map((a, i) => ({ id: `c${i}`, title: a.name, agent: a.name })), { id: 'done', title: 'Done', closes: true }],
  ...(checks ? { checks } : {}),
});

/** A store with the read methods doctor uses, and the methods of the real store that save, which record each call. */
export function fakeStore(options: { agents?: AgentDef[]; flow?: Flow; assistant?: AssistantSetting; autoSync?: boolean; unshared?: string } = {}) {
  const agents = options.agents ?? team();
  const writes: string[] = [];
  const write = (name: string) => (): void => void writes.push(name);
  return {
    writes,
    flow: options.flow ?? flowWith(agents, CHECKS),
    autoSync: options.autoSync ?? true,
    getAgent: (name: string) => agents.find((a) => a.name === name),
    assistantSetting: (): AssistantSetting => options.assistant ?? {},
    unshared: () => options.unshared ?? '',
    setFlow: write('setFlow'),
    setRepo: write('setRepo'),
    createSpec: write('createSpec'),
    saveSpec: write('saveSpec'),
    saveAgent: write('saveAgent'),
    deleteAgent: write('deleteAgent'),
    saveRun: write('saveRun'),
    addUsage: write('addUsage'),
    setAutoSync: write('setAutoSync'),
    setAssistant: write('setAssistant'),
    log: write('log'),
  };
}

/** The state files as paths relative to `.agent-mut/`; an Error is a file that cannot be read. */
export function fakeState(files: Record<string, string | Error>): StateReader {
  return {
    list: (dir) => Object.keys(files).filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1)),
    read: (path) => {
      const content = files[path];
      if (content instanceof Error) throw content;
      return content;
    },
  };
}

/** A healthy machine: every check is ok. */
export const fakeDeps = (overrides: Partial<DoctorDeps> = {}): DoctorDeps => ({
  store: fakeStore(),
  has: () => true,
  env: {},
  github: { repo: 'owner/project', role: async () => 'admin', tokenScopes: async () => ['repo', 'project'] },
  unshared: () => [],
  state: fakeState({ 'meta.json': '{}', 'activity.jsonl': '{"agent":"x"}\n', 'steps.jsonl': '{"kind":"call"}\n', 'runs/r1.json': '{"id":"r1"}' }),
  platform: 'linux',
  nodeVersion: '22.18.0',
  gitRepo: async () => true,
  fetch: async () => ({ ok: true, status: 200 }),
  workspace: { port: 4747, running: async () => false },
  timeoutMs: 50,
  ...overrides,
});
