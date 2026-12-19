// The built-in agents. Each one owns a part of the workspace and reacts to the
// actions that the interface sends.

import { chatAgent } from './chat.ts';
import type { Agent } from './runtime.ts';
import { budgetAgent, checksAgent, flowAgent, guardrailsAgent, rulesAgent } from './actions/flow.ts';
import { specAgent } from './actions/spec.ts';
import { runAgent } from './actions/run.ts';
import { agentBuilder } from './actions/agents.ts';
import { syncAgent } from './actions/sync.ts';
import { settingsAgent, surfaceAgent } from './actions/settings.ts';
import { assistant } from './actions/assistant.ts';
import { activityAgent } from './actions/activity.ts';
import { insightsAgent } from './actions/insights.ts';
import { stepsAgent } from './actions/steps.ts';
import { doctorAgent } from './actions/doctor.ts';
import { iterationAgent } from './actions/iteration.ts';
import { langfuseAgent } from './actions/langfuse.ts';
import { screensAgent } from './actions/screens.ts';

// ---------------------------------------------------------------------------
// Column agents: user-defined agents that work on a spec.
//   no tools      the agent rewrites the spec text
//   read          the same, after reading a checkout of the repository
//   edit          the agent changes files on a branch; agent-mut commits them
//   publish       agent-mut also pushes the branch and opens a pull request
//   review        the agent reads the spec's pull request and answers approve or reject
//   merge         agent-mut merges a pull request the agent approved, when its rules allow
//   traces        on the Anthropic API, the agent also gets two read-only Langfuse tools (list_traces, get_trace)

// They live in `github/labels.ts`, so that the sync uses them too; also exported here, next to `labelHumanNeeded`.
export { HUMAN_NEEDED_LABEL, unlabelHumanNeeded } from '../github/labels.ts';
export { labelHumanNeeded } from './steps/review.ts';
export { runColumnAgent, runColumnAgentOutcome } from './steps/column.ts';
export { changeSpec } from './actions/spec.ts';
export { runController, runInProgress } from './actions/run.ts';

export const builtinAgents: Agent[] = [flowAgent, budgetAgent, rulesAgent, guardrailsAgent, checksAgent, specAgent, runAgent, agentBuilder, syncAgent, settingsAgent, assistant, chatAgent, surfaceAgent, activityAgent, stepsAgent, insightsAgent, doctorAgent, langfuseAgent, iterationAgent, screensAgent];
