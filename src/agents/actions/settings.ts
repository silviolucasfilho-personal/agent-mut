// The built-in agents of this machine's settings and panels: the provider and model of the Ask box,
// agent drafts and agent screens, and the closing of panels.

import { checkBase, checkHidden, settingsFields } from '../../api/drafted.ts';
import { refusedRequest } from '../../core/failures.ts';
import { describeAssistant, effectiveAssistant, readAssistantChoice } from '../assistant-setting.ts';
import { SETTINGS_SURFACE } from '../dashboard.ts';
import { failAction, textOf } from '../runtime.ts';
import type { Agent, Context } from '../runtime.ts';

// ---------------------------------------------------------------------------
// settings: the provider of the Ask box, agent drafts and agent screens; a choice of this machine.

/** What applies now, in one line, e.g. "Now: Anthropic API · claude-opus-5-5 (the default, because ANTHROPIC_API_KEY is set)." */
export function settingsLine(context: Context): string {
  const { harness, model } = effectiveAssistant(context.store, context.apiKeySet === true);
  const why = context.store.assistantSetting().harness ? 'saved on this machine' : context.apiKeySet ? 'the default, because ANTHROPIC_API_KEY is set' : 'the default, because ANTHROPIC_API_KEY is not set';
  return `Now: ${describeAssistant(context.llm, harness, model)} (${why}).`;
}

/** Validates and saves the choice; returns "<provider> · <model>". Nothing is saved when it is not valid. */
export function saveAssistant(context: Context, input: Record<string, unknown>): string {
  const choice = readAssistantChoice(input);
  context.store.setAssistant(choice);
  const described = describeAssistant(context.llm, choice.harness, choice.model);
  context.changes?.push(`chose ${described} for the Ask box, agent drafts and agent screens`);
  context.store.log('settings', `the Ask box, agent drafts and agent screens now use ${described}`);
  return described;
}

export const settingsAgent: Agent = {
  name: 'settings',
  description: 'Chooses the provider and model of the Ask box, agent drafts and agent screens on this machine.',
  actions: {
    open: (_input, context) => context.dashboard.openSettings(settingsLine(context)),
    save: (input, context) => {
      // A drafted save of the web app, typed against `base`.
      if (input.base !== undefined) {
        const fields = () => settingsFields(context.store, context.apiKeySet === true);
        checkBase(context, input.base, fields);
        checkHidden(context, fields().model);
      }
      const described = saveAssistant(context, input);
      context.dashboard.closeSurface(SETTINGS_SURFACE);
      context.dashboard.status(`Saved: ${described}`);
    },
  },
};

// ---------------------------------------------------------------------------
// surface: closes panels.

export const surfaceAgent: Agent = {
  name: 'surface',
  description: 'Closes panels.',
  actions: {
    close: (input, context) => {
      const { dashboard, surfaces } = context;
      const id = textOf(input, 'surfaceId', 80);
      dashboard.closeSurface(id);
      // A surface that is still there is one that cannot be closed; one that was never there is closed already.
      if (surfaces.has(id)) failAction(context, 'surface', refusedRequest({ outcome: 'nothing' }, { reason: 'This part of the app cannot be closed.' }));
    },
  },
};
