// The refusal of a request to customize, which the chat and `assistant.prompt` give without a model call. A leaf
// module: `chat.ts` imports the assistant, so the assistant cannot import it from there.

/** What the chat and the Ask box answer to a request to customize a screen or a panel. */
export const NO_CUSTOMIZE = 'Screens can no longer be customized. Nothing was changed.';

const BARE_CUSTOMIZE = /^(please\s+)?customi[sz]e\s+(this|the current)\s+(screen|tab)\s*[.!]?$/i;
const CUSTOMIZE_VERB = /^(please\s+)?(hide|remove|move|rename)\b[^?\n]*\b(here|this\s+(screen|tab))\s*[.!]?$/i;

// A data request: show, display, list or keep with a word that narrows or orders ("only", "just", "sorted", "newest",
// "first 10"), or filter/sort/limit, ending with "here" or "this screen/tab".
const DATA_REQUEST = /^(please\s+)?((show|display|list|keep)\b[^?\n]*\b(only|just|sorted|newest|oldest|first\s+\d+|top\s+\d+)\b|(filter|sort|limit)\b)[^?\n]*\b(here|this\s+(screen|tab))\s*[.!]?$/i;

// A tab or a panel named after "customize", whatever follows the name. "spec" names the panel only with the word for
// it: "customize the spec of the login" is a request about a spec.
const NAMED_CUSTOMIZE = /^(please\s+)?customi[sz]e\s+(the\s+)?(board|dependencies|archived|activity|steps|insights|files|flow|agents|screens|chat|settings|health|langfuse|run report|trace tree|spec(?=\s+(?:panel|dialog|editor)(?![\w-])))(?![\w-])/i;

/**
 * Whether a message asks to customize a screen or a panel: "customize this screen", "customize the board" or
 * "customize the chat", a verb (hide, remove, move, rename) or a data request ("show only specs with dependencies
 * here") that ends with "here" or "this screen/tab". A question about the screen never is one.
 */
export const isCustomizeRequest = (text: string): boolean => [BARE_CUSTOMIZE, CUSTOMIZE_VERB, DATA_REQUEST, NAMED_CUSTOMIZE].some((pattern) => pattern.test(text.trim()));
