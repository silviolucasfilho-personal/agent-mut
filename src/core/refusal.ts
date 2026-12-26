// A refusal of an action, or of a validator that it calls. Its message stays the plain reason, which is what a model,
// a run, a sync and the command line's own paths read; `refusalError` of `failures.ts` words it for the person who
// asked. A leaf module, so that the validators can throw it without importing the failure builder.

/**
 * A deliberate refusal that keeps its own words wherever it is shown. `agent-mut bus` and `project connect` word it as a
 * refused request; any other error they meet is a failure whose raw text is not printed.
 */
export class PlainRefusal extends Error {}

/** A `PlainRefusal` thrown after something was written: what was changed is not known. */
export class UnsettledRefusal extends PlainRefusal {}

export interface RefusalOptions {
  /** The reason of the public message, when the plain one holds an id or raw detail. */
  reason?: string;
  /** Set when the refusal reports a missing item; `name` is a name a person chose, never an id. */
  missing?: { item: 'screen' | 'flow column' | 'preview' | 'agent'; name?: string };
}

export class Refusal extends Error {
  readonly reason: string | undefined;
  readonly missing: RefusalOptions['missing'];

  constructor(message: string, { reason, missing }: RefusalOptions = {}) {
    super(message);
    this.reason = reason;
    this.missing = missing;
  }
}
