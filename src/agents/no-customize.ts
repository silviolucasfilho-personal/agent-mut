// The refusals of a request to customize a screen, to make one or to open a saved one, which the chat and
// `assistant.prompt` give without a model call. A leaf module: `chat.ts` imports the assistant, so the assistant cannot import it from there.

/** What the chat and the Ask box answer to a request to customize a screen or a panel. */
export const NO_CUSTOMIZE = 'Screens can no longer be customized. Nothing was changed.';

/** What every entry point answers to a request for a screen. */
export const NO_SCREENS = 'Screens can no longer be made. Nothing was changed.';

/** What every entry point answers to a request to open a saved screen. */
export const NO_SAVED_SCREENS = 'Saved screens can no longer be opened. Their files are kept on disk. Nothing was changed.';

const BARE_CUSTOMIZE =/^(please\s+)?customi[sz]e\s+(this|the current)\s+(screen|tab)\s*[.!]?$/i;
const CUSTOMIZE_VERB = /^(please\s+)?(hide|remove|move|rename)\b[^?\n]*\b(here|this\s+(screen|tab))\s*[.!]?$/i;

// A data request: show, display, list or keep with a word that narrows or orders ("only", "just", "sorted", "newest",
// "first 10"), or filter/sort/limit, ending with "here" or "this screen/tab".
const DATA_REQUEST = /^(please\s+)?((show|display|list|keep)\b[^?\n]*\b(only|just|sorted|newest|oldest|first\s+\d+|top\s+\d+)\b|(filter|sort|limit)\b)[^?\n]*\b(here|this\s+(screen|tab))\s*[.!]?$/i;

// A tab or a panel named after "customize", whatever follows the name. "spec" names the panel only with the word for
// it: "customize the spec of the login" is a request about a spec.
const NAMED_CUSTOMIZE = /^(please\s+)?customi[sz]e\s+(the\s+)?(board|dependencies|archived|activity|steps|insights|files|flow|agents|screens|chat|settings|health|langfuse|run report|trace tree|spec(?=\s+(?:panel|dialog|editor)(?![\w-])))(?![\w-])/i;

// A request for a screen. Only "a", "an" or "another" count, so that "show the settings panel" is none.
const ASKING = String.raw`^(please\s+)?((can|could|will|would)\s+you\s+(please\s+)?)?`;
const A_SCREEN = String.raw`(\s+me)?\s+(a|an|another)\s+(new\s+)?(screen|dashboard|panel)(?![\w-])`;
const SHOW_SCREEN = new RegExp(`${ASKING}(show|display|render|draw|give)${A_SCREEN}`, 'i');
// A verb that makes also names work on the project: "build a dashboard page for the users" is about a spec. So the
// request ends at the screen, or says what it shows.
const MAKE_SCREEN = new RegExp(`${ASKING}(make|create|generate|build|design)${A_SCREEN}${String.raw`(\s+(of|with|showing|listing|that\s+(shows|lists))\b|\s*[.!?]?$)`}`, 'i');
const AS_SCREEN = new RegExp(`${ASKING}${String.raw`(show|display|render|list|summari[sz]e|visuali[sz]e)\b[^?\n]*\bas\s+a\s+(screen|dashboard)\s*[.!?]?$`}`, 'i');
// Only "this", "that" or "it" before "as a screen", so that "save the settings as a screen" is none.
const SAVE_AS_SCREEN = new RegExp(`${ASKING}${String.raw`save\s+(this|that|it)\s+as\s+(a|another)\s+(new\s+)?(screen|dashboard)\s*[.!?]?$`}`, 'i');
const OPEN_SAVED =new RegExp(`${ASKING}${String.raw`(open|reopen|show|load|display)(\s+me)?(\s+(my|the|a|our|that))?\s+saved\s+(screen|dashboard)s?(?![\w-])`}`, 'i');

/**
 * Whether a message asks to customize a screen or a panel: "customize this screen", "customize the board" or
 * "customize the chat", a verb (hide, remove, move, rename) or a data request ("show only specs with dependencies
 * here") that ends with "here" or "this screen/tab". A question about the screen never is one.
 */
export const isCustomizeRequest = (text: string): boolean => [BARE_CUSTOMIZE, CUSTOMIZE_VERB, DATA_REQUEST, NAMED_CUSTOMIZE].some((pattern) => pattern.test(text.trim()));

/**
 * Whether a message asks for a screen: "show me a dashboard", "make a screen of the blocked specs", "show the specs
 * as a screen" or "save this as a screen". A message that only mentions a screen is none.
 */
export const isScreenRequest = (text: string): boolean => [SHOW_SCREEN, MAKE_SCREEN, AS_SCREEN, SAVE_AS_SCREEN].some((pattern) => pattern.test(text.trim()));

/** Whether a message asks to open a saved screen: "open my saved screen" or "show the saved screens". */
export const isSavedScreenRequest = (text: string): boolean => OPEN_SAVED.test(text.trim());

/** The answer to a request that is refused without a model call; undefined for any other message. */
export const screenRefusal = (text: string): string | undefined =>
  isCustomizeRequest(text) ? NO_CUSTOMIZE : isSavedScreenRequest(text) ? NO_SAVED_SCREENS : isScreenRequest(text) ? NO_SCREENS : undefined;
