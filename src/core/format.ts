// How the observability views write their numbers: token counts, durations and cost. Pure, so that the Spec panel,
// the command line and the other cards write them the same way.

/** A token count: `950`, `1.5k` (one decimal under 10k), `80k`, `1.2M` (one decimal from a million on). */
export function formatTokens(count: number): string {
  const n = Math.max(0, Math.round(count));
  if (n < 1000) return String(n);
  // Rounded first, so that 9,960 is `10k` and not `10.0k`, and 999,600 is `1.0M` and not `1000k`.
  if (Math.round(n / 100) < 100) return `${(n / 1000).toFixed(1)}k`;
  if (Math.round(n / 1000) < 1000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** A duration in seconds: `45 s` under a minute, `41 min` under an hour, `2 h 5 min` from an hour on. */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const minutes = Math.round(s / 60);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** A cost in dollars with two decimals: `$4.10`. */
export function formatCost(dollars: number): string {
  return `$${Math.max(0, dollars).toFixed(2)}`;
}
