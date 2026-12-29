// The built-in agent of the Health panel: it runs the checks of `agent-mut doctor` inside the running workspace, with
// the workspace's own store, environment, program lookup and GitHub connection. The checks stay defined in
// `src/cli/doctor.ts`; this agent only builds what they inspect and shows the result. The last result is kept in
// memory, one per store: nothing is saved, and the checks never run on their own.

import { homedir } from 'node:os';
import { gitRepoAt, runDoctor, stateReader } from '../../cli/doctor.ts';
import type { DoctorDeps } from '../../cli/doctor.ts';
import type { Store } from '../../core/store.ts';
import { roleOfPermission } from '../../github/roles.ts';
import { unsharedState } from '../../github/unshared.ts';
import { HEALTH_SURFACE } from '../dashboard.ts';
import { onPath } from '../harness.ts';
import type { Agent, Context } from '../runtime.ts';
import { healthData, healthLabel, healthSummary } from '../views/data.ts';
import type { HealthState } from '../views/data.ts';
import { healthComponents } from '../views/panels.ts';

const states = new WeakMap<Store, HealthState>();

/** Whether the checks of this workspace run now, and their last result. */
export function healthState(store: Store): HealthState {
  let state = states.get(store);
  if (!state) {
    state = { running: false };
    states.set(store, state);
  }
  return state;
}

/** What the checks inspect inside the workspace: its store, the process environment, its program lookup and its GitHub connection. */
export function workspaceDoctorDeps(context: Context): DoctorDeps {
  const { store, github } = context;
  return {
    store,
    has: context.lookup ?? onPath,
    env: process.env,
    // The workspace's own connection: who is signed in, and that user's permission on the repository.
    github: github
      ? {
          repo: github.repo,
          role: async () => roleOfPermission(await github.permissionOf(await github.currentLogin())),
          project: (number) => github.getProject(number),
          tokenScopes: (signal) => github.tokenScopes(signal),
        }
      : null,
    unshared: (repo) => unsharedState(store, repo),
    state: stateReader(store.dir),
    platform: process.platform,
    nodeVersion: process.versions.node,
    gitRepo: () => gitRepoAt(store.projectDir),
    fetch: (url, init) => fetch(url, init),
    // Never asked: inside the workspace, the workspace check says "this workspace".
    workspace: { port: 0, running: async () => true },
    insideWorkspace: true,
    mcp: { cwd: store.projectDir, home: homedir() },
  };
}

/** Shows what the workspace knows now in the Health panel (opening it with `open`, else only when it is open) and in the header button. */
export function showHealth(context: Context, open: boolean): void {
  const { surfaces, dashboard, store } = context;
  const state = healthState(store);
  const data = healthData(state);
  if (dashboard.isOpen(HEALTH_SURFACE)) surfaces.setData(HEALTH_SURFACE, '/health', data);
  else if (open) surfaces.create(HEALTH_SURFACE, healthComponents(), { health: data });
  dashboard.setAppData('/healthLabel', healthLabel(state.last?.checks));
  dashboard.panelListener(['health']);
}

export const doctorAgent: Agent = {
  name: 'doctor',
  description: 'Runs the checks of `agent-mut doctor` inside the workspace and shows them in the Health panel.',
  actions: {
    run: async (_input, context) => {
      const state = healthState(context.store);
      context.show?.({ open: 'health' });
      // A request while the checks run starts no second run: the running one finishes normally.
      if (state.running) return showHealth(context, true);
      state.running = true;
      showHealth(context, true);
      try {
        const checks = await runDoctor({ ...(context.doctorDeps ?? workspaceDoctorDeps)(context), insideWorkspace: true });
        const at = context.dashboard.clock();
        state.last = { checks, at };
        // The answer of the action: `agent-mut act doctor.run` prints this line.
        const summary = healthSummary(checks, at);
        context.dashboard.status(summary);
        context.store.log('doctor', `checked: ${summary}`);
      } finally {
        // Also when the checks throw, so that the panel never stays on "Checking…".
        state.running = false;
        showHealth(context, false);
      }
    },
  },
};
