import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observationsToTreeNodes, showCommand, tracesCommand } from '../src/langfuse-commands.ts';
import { createLangfuseReader, filterOf } from '../src/langfuse-read.ts';
import type { Observation } from '../src/langfuse-read.ts';
import { FakeLangfuseReader } from './helpers.ts';

const REPO = 'owner/project';

const obs = (fields: Partial<Observation> & Pick<Observation, 'id' | 'traceId' | 'name' | 'type' | 'startTime'>, seconds = 2): Observation => ({
  endTime: new Date(Date.parse(fields.startTime) + seconds * 1000).toISOString(),
  metadata: {},
  ...fields,
});

/** A step as the SDK writes it with a trace id of its own: its top observation has a parent that is no observation. */
function orphanStep(reader: FakeLangfuseReader): void {
  reader.rows.push(
    obs({ id: 'top', traceId: 'o1', parentId: 'bf9b836e4fd17422', name: 'reviewer', type: 'span', startTime: '2026-01-02T10:00:00.000Z', sessionId: `${REPO}#7`, metadata: { step: 'reviewer', issue: '7', outcome: 'approved' } }, 10),
    obs({ id: 'kid', traceId: 'o1', parentId: 'top', name: 'call-model', type: 'generation', startTime: '2026-01-02T10:00:01.000Z', cost: 0.25 }),
    // An old-style step, with no parent at all.
    obs({ id: 'old', traceId: 'o0', name: 'builder', type: 'span', startTime: '2026-01-01T10:00:00.000Z', sessionId: `${REPO}#7`, metadata: { step: 'builder', issue: '7', outcome: 'done' } }),
  );
}

test('a step whose top observation has a missing parent is listed once with its outcome, and its tree starts at it', async () => {
  const reader = new FakeLangfuseReader();
  orphanStep(reader);
  for (const filters of [{ issue: 7 }, { issue: 7, step: 'reviewer' }, { outcome: 'approved' }]) {
    const lines = (await tracesCommand(reader, REPO, filters)).text.split('\n').filter((line) => /\bo1$/.test(line));
    assert.equal(lines.length, 1, JSON.stringify(filters));
    assert.match(lines[0]!, /reviewer\s+#7\s+approved/);
  }
  assert.equal((await tracesCommand(reader, REPO, { issue: 7 })).text.split('\n').length, 3, 'the child is not a step');
  assert.match((await tracesCommand(reader, REPO, { issue: 7 }, { cost: true })).text, /\$0\.2500\s+o1/);

  const shown = await showCommand(reader, REPO, { issue: 7, step: 'reviewer' });
  assert.deepEqual(shown, { code: 0, text: 'trace o1\nreviewer · span · 10.0s\n  call-model · generation · 2.0s · $0.2500' });
  const { nodes } = observationsToTreeNodes('o1', await reader.observations('o1'));
  assert.deepEqual(nodes[0]!.children.map((node) => [node.id, node.children.map((child) => child.id)]), [['top', ['kid']]]);
});

test('the reader sends the roots filter and the step marker filter with the same conditions, and keeps one row per step and no children', async () => {
  const query = { sessionId: 'owner/project#7', metadata: { outcome: 'approved', run: 'r1' }, limit: 20 };
  const conditions = (marker: boolean): unknown[] => filterOf(query, marker);
  assert.deepEqual(conditions(false)[0], { type: 'null', column: 'parentObservationId', operator: 'is null', value: '' });
  assert.deepEqual(conditions(true)[0], { type: 'stringObject', column: 'metadata', key: 'step', operator: 'contains', value: '' });
  // Every observation of a step carries `step`, so the marker also asks for the types a step's top can have.
  assert.deepEqual(conditions(true)[1], { type: 'stringOptions', column: 'type', operator: 'any of', value: ['AGENT', 'SPAN'] });
  assert.deepEqual(conditions(true).slice(2), conditions(false).slice(1));
  assert.equal(conditions(true).length, 5);

  const filters: unknown[] = [];
  const step = { id: 'top', traceId: 't1', name: 'reviewer', startTime: '2026-01-02T10:00:00Z', sessionId: 'owner/project#7', metadata: { step: 'reviewer', outcome: 'approved', run: 'r1' } };
  const json = (body: unknown): Response => new Response(JSON.stringify(body));
  const fetcher = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const first = JSON.parse(url.searchParams.get('filter')!)[0] as { column: string };
    filters.push(first.column);
    const rows =
      first.column === 'parentObservationId'
        ? // The roots filter matches the step too (as a Langfuse that answers it would), and a child of it.
          [{ ...step, parentObservationId: null }, { id: 'kid', traceId: 't1', name: 'call-model', startTime: '2026-01-02T10:00:01Z', parentObservationId: 'top', metadata: { outcome: 'approved', run: 'r1' } }]
        : // The marker read: the step, and a tool of another step whose top is not in this result. It carries `step` too
          // (the metadata is propagated to every observation), and must not be listed as a step.
          [
            { ...step, parentObservationId: 'missing' },
            { id: 'leak', traceId: 't2', name: 'post-review', type: 'TOOL', startTime: '2026-01-02T11:00:00Z', sessionId: 'owner/project#7', parentObservationId: 'elsewhere', metadata: { step: 'reviewer', outcome: 'approved', run: 'r1' } },
          ];
    return json({ data: rows, meta: {} });
  }) as typeof fetch;
  const reader = createLangfuseReader({ publicKey: 'pk', secretKey: 'sk', baseUrl: 'https://langfuse.test' }, fetcher);
  const rows = await reader.roots(query);
  assert.deepEqual(rows.map((row) => row.id), ['top']);
  assert.deepEqual([...filters].sort(), ['metadata', 'parentObservationId']);
});

test('a step with a missing parent is kept, while a child on a later page of the same read is dropped', async () => {
  const step = { id: 'top', traceId: 't1', name: 'builder', startTime: '2026-01-02T10:00:00Z', metadata: { step: 'builder' } };
  const fetcher = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const marker = (JSON.parse(url.searchParams.get('filter')!)[0] as { column: string }).column === 'metadata';
    if (marker) return new Response(JSON.stringify({ data: [{ ...step, parentObservationId: 'gone' }], meta: {} }));
    if (!url.searchParams.get('cursor')) return new Response(JSON.stringify({ data: [], meta: { cursor: 'c2' } }));
    return new Response(JSON.stringify({ data: [{ id: 'kid', traceId: 't1', name: 'x', startTime: '2026-01-02T10:00:01Z', parentObservationId: 'top', metadata: {} }], meta: {} }));
  }) as typeof fetch;
  const reader = createLangfuseReader({ publicKey: 'pk', secretKey: 'sk', baseUrl: 'https://langfuse.test' }, fetcher);
  assert.deepEqual((await reader.roots({ limit: 20 })).map((row) => row.id), ['top']);
});
