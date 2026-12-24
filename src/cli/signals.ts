// How a command that works on its own is stopped from outside: `run start` and `mcp serve`.

/** Calls `stop` on the first of each of these signals; a second one of the same signal ends the process at once. */
export function onStopSignal(signals: NodeJS.Signals[], stop: () => void): void {
  for (const signal of signals) process.once(signal, () => stop());
}
