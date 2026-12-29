// The changes of the workspace that the chat may propose, by the names of their operations. These need Apply;
// `openSettings` runs at once and the others of the Ask box are not offered.
export const CHAT_OPERATIONS: readonly string[] = ['setFlow', 'createSpec', 'updateSpec', 'saveAgent', 'setAssistant'];
