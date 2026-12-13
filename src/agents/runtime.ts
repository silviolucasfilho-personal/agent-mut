// The agent runtime: every user action from the interface is routed to the agent
// that owns it. Action names are `<agent>.<verb>`.

import type { JsonObject, UserAction } from '../a2ui/protocol.ts';
import type { Surfaces } from '../a2ui/surfaces.ts';
import type { Store } from '../core/store.ts';
import type { AutoSync } from '../github/autosync.ts';
import type { GitHub } from '../github/gh.ts';
import type { Dashboard } from './dashboard.ts';
import type { Llm } from './llm.ts';

export interface Context {
  store: Store;
  surfaces: Surfaces;
  dashboard: Dashboard;
  llm: Llm;
  /** Undefined when the project has no GitHub repository that `gh` can reach. */
  github: GitHub | undefined;
  /** Set by a workspace that has a GitHub repository. */
  autoSync?: AutoSync;
}

export type Handler = (input: JsonObject, context: Context) => Promise<void> | void;

export interface Agent {
  name: string;
  description: string;
  actions: Record<string, Handler>;
}

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A trimmed string from untrusted action context; anything else is ''. */
export function textOf(input: JsonObject, key: string, max = 20_000): string {
  const value = input[key];
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export class Runtime {
  private readonly handlers = new Map<string, { agent: Agent; handler: Handler }>();
  private readonly agentListeners = new Set<(agent: string, action: Pick<UserAction, 'name' | 'context'>) => void>();
  readonly context: Context;

  constructor(context: Context, agents: Agent[]) {
    this.context = context;
    for (const agent of agents) {
      for (const [verb, handler] of Object.entries(agent.actions)) {
        this.handlers.set(`${agent.name}.${verb}`, { agent, handler });
      }
    }
  }

  has(name: string): boolean {
    return this.handlers.has(name);
  }

  /** Listens to the actions that users trigger on the interface of a user-built agent. */
  onAgentAction(listener: (agent: string, action: Pick<UserAction, 'name' | 'context'>) => void): void {
    this.agentListeners.add(listener);
  }

  /**
   * Runs an action. Failures are reported in the interface and the activity log, never thrown.
   * An action from a surface that a user-built agent declared goes to that agent only: the
   * owner is the one recorded when the surface was registered, and the action name is not used.
   */
  async dispatch(action: Pick<UserAction, 'name' | 'context'> & { surfaceId?: string }): Promise<void> {
    const { store, dashboard, surfaces } = this.context;
    const owner = action.surfaceId === undefined ? undefined : surfaces.ownerOf(action.surfaceId);
    if (owner !== undefined) {
      store.log(owner, `received the action \`${action.name.slice(0, 80)}\` from its interface`);
      for (const listener of this.agentListeners) listener(owner, { name: action.name, context: action.context ?? {} });
      return;
    }
    const entry = this.handlers.get(action.name);
    if (!entry) {
      store.log('runtime', `ignored the unknown action \`${action.name}\``);
      return;
    }
    try {
      await entry.handler(action.context ?? {}, this.context);
    } catch (error) {
      dashboard.status(`⚠ ${errorMessage(error)}`);
      store.log(entry.agent.name, `failed: ${errorMessage(error)}`);
    }
  }
}
