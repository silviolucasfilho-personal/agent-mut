// Reads the step comments of the whole repository into the cache of this workspace (`.agent-mut/steps-remote.json`),
// so that the steps of every workspace are counted here. The read is incremental (`since` and ETag) and takes every
// page; a comment counts only when its author may write to the repository.

import { stepsOf, writerCheck } from '../bus/marker.ts';
import type { StepMarker } from '../bus/marker.ts';
import { isEntry } from '../core/ledger.ts';
import type { RemoteSteps, StepEntry, UsageEntry } from '../core/ledger.ts';
import type { Store } from '../core/store.ts';
import type { GitHub } from './gh.ts';

/** A read starts this long before the newest comment seen, so that none written at that moment is missed. */
const OVERLAP_MS = 60_000;

/** The ledger record of a step marker; undefined when it lacks what the views read. */
function recordOf(marker: StepMarker): StepEntry | UsageEntry | undefined {
  const { v: _v, outbox: _outbox, ...record } = marker;
  if (!isEntry(record) || record.kind === 'call' || Number.isNaN(Date.parse(record.time))) return undefined;
  if (typeof record.issue === 'number') return record;
  // A delegated task without a spec is named after the task.
  if (record.issue === undefined && record.kind === 'step' && typeof record.delegated === 'string') return { ...record, spec: `task:${record.delegated}` };
  // Without its issue a record would keep the card id of the machine that posted it, which may be another card here. A
  // step or usage record of a run whose spec has no issue (posted on the run issue) is named after its run instead.
  return record.issue === undefined && typeof record.run === 'string' ? { ...record, spec: `run:${record.run}` } : undefined;
}

/** Brings the cache up to date. Never throws: after a failure the cache stays as it was, and the next read tries again. */
export async function refreshSteps(store: Store, github: GitHub): Promise<{ problem?: string; error?: unknown }> {
  try {
    const saved = store.remoteSteps();
    const cache: RemoteSteps = saved.repo === github.repo ? saved : { repo: github.repo, records: {} };
    const read = await github.readComments({ since: cache.since, etag: cache.etag });
    if (read.notModified) return {};
    const records = { ...cache.records };
    const isWriter = writerCheck(github, Date.now);
    let newest = '';
    for (const comment of read.comments) {
      const [marker] = await stepsOf([comment], isWriter);
      const record = marker && recordOf(marker);
      // A comment that was edited and is no step record any more counts no longer.
      if (record) records[comment.id] = record;
      else delete records[comment.id];
      if (comment.updatedAt > newest) newest = comment.updatedAt;
    }
    const next = newest ? new Date(Date.parse(newest) - OVERLAP_MS).toISOString() : '';
    // The ETag belongs to the query it answered: a new `since` is a new query.
    store.saveRemoteSteps(next > (cache.since ?? '') ? { repo: github.repo, since: next, records } : { repo: github.repo, since: cache.since, etag: read.etag, records });
    return {};
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error), error };
  }
}
