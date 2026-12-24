import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dropTrailingBlock, joinDamagedBody, joinIssueBody, splitIssueBody } from '../src/github/spec-block.ts';
import type { BlockFields } from '../src/github/spec-block.ts';

const fields: BlockFields = {
  humanNeeded: 'Is `a --> b` > c?',
  questions: { askedBy: 'planner', askedAt: '2026-01-01T00:00:00.000Z', questions: [{ id: 'q1', text: 'Which --> way?', kind: 'one', options: ['a', 'b'] }] },
  dependencies: [4, 12],
  completedAt: '2026-01-02T00:00:00.000Z',
};
const valid = { state: 'valid', fields } as const;
const absent = { state: 'absent' } as const;
const some: BlockFields = { dependencies: [3] };

test('text with -->, > and fenced blocks survives a round trip, and the block holds no --> before its end', () => {
  const texts = ['A --> B > C', '```mermaid\nflowchart TD\n  A --> B\n```', 'ends with newlines\n\n\n', '~~~\n<!-- agent-mut:spec\n~~~\n', ''];
  for (const text of texts) {
    const body = joinIssueBody(text, fields, false);
    assert.deepEqual(splitIssueBody(body), { text, block: valid }, text);
    const block = body.slice(body.lastIndexOf('<!-- agent-mut:spec'));
    assert.equal(block.indexOf('-->'), block.length - 3);
    assert.doesNotMatch(block, /\n[ \t]*\n/);
  }
});

test('text typed after the block stays text, and the block is found', () => {
  const body = `${joinIssueBody('Before.', some, false)}\n\nTyped after.\n`;
  assert.deepEqual(splitIssueBody(body), { text: 'Before.\n\nTyped after.\n', block: { state: 'valid', fields: some } });
});

test('a damaged block and an unknown version keep their content and are put back as they were', () => {
  for (const raw of ['<!-- agent-mut:spec\n{broken\n-->', '<!-- agent-mut:spec\n{"version":2}\n-->', '<!-- agent-mut:spec\n{"version":1,"dependencies":["x"]}\n-->', '<!-- agent-mut:spec\n{"version":1']) {
    const split = splitIssueBody(`Text.\n\n${raw}`);
    assert.deepEqual(split, { text: 'Text.', block: { state: 'damaged', raw } }, raw);
    assert.equal(joinDamagedBody(split.text, raw), `Text.\n\n${raw}`);
  }
});

test('a marker with no --> ends at the first blank line, and a later mermaid arrow stays text', () => {
  const raw = '<!-- agent-mut:spec\n{"version":1';
  const after = '```mermaid\nflowchart TD\n  A --> B\n```';
  assert.deepEqual(splitIssueBody(`Text.\n\n${raw}\n\n${after}`), { text: `Text.\n\n${after}`, block: { state: 'damaged', raw } });
});

test('a marker quoted in a sentence or in a closed fence stays text, with and without a real block', () => {
  const quotes = [
    'The block is recognised by the marker `<!-- agent-mut:spec` and starts at version 1.',
    '```\n<!-- agent-mut:spec\n{"version":1}\n-->\n```',
  ];
  for (const text of quotes) {
    assert.deepEqual(splitIssueBody(text), { text, block: absent }, text);
    assert.deepEqual(splitIssueBody(joinIssueBody(text, some, false)), { text, block: { state: 'valid', fields: some } }, text);
    assert.equal(dropTrailingBlock(text), text);
  }
});

test('no block is added for empty fields, and an existing one is written with empty values', () => {
  assert.equal(joinIssueBody('Text.', {}, false), 'Text.');
  assert.equal(joinIssueBody('Text.', { dependencies: [] }, false), 'Text.');
  const body = joinIssueBody('Text.', {}, true);
  assert.match(body, /"humanNeeded":null,"questions":null,"dependencies":\[\],"completedAt":null/);
  assert.deepEqual(splitIssueBody(body), { text: 'Text.', block: { state: 'valid', fields: {} } });
});

test('null means "not set" for every field', () => {
  const body = 'Text.\n\n<!-- agent-mut:spec\n{"version":1,"humanNeeded":null,"questions":null,"dependencies":null,"completedAt":null}\n-->';
  assert.deepEqual(splitIssueBody(body), { text: 'Text.', block: { state: 'valid', fields: {} } });
});

test('an unclosed fence in the text is closed before the block, and the text comes back as it was', () => {
  for (const [text, closer] of [['```js\ncode', '```'], ['~~~~\ncode\n```\n', '~~~~']] as const) {
    const body = joinIssueBody(text, some, false);
    assert.ok(body.includes(`\n${closer}\n\n<!-- agent-mut:spec\n`), body);
    assert.deepEqual(splitIssueBody(body), { text, block: { state: 'valid', fields: some } });
  }
});

test('a fence inside a list item or a blockquote gets no closing line', () => {
  for (const text of ['- item\n\n  ```\n  code', '- ```\n  code', '> ```\n> code']) {
    const body = joinIssueBody(text, some, false);
    assert.ok(body.startsWith(`${text}\n\n<!-- agent-mut:spec\n`), body);
    assert.ok(!body.includes('"fence"'));
    assert.deepEqual(splitIssueBody(body), { text, block: { state: 'valid', fields: some } });
  }
});

test('CRLF: the block and the fences are found, and line endings alone change nothing', () => {
  const crlf = (text: string): string => text.replace(/\n/g, '\r\n');
  for (const text of ['Line one.\nLine two.\n', '```\n<!-- agent-mut:spec\n```', '```\nunclosed']) {
    assert.deepEqual(splitIssueBody(crlf(joinIssueBody(text, some, false))), { text, block: { state: 'valid', fields: some } }, text);
  }
});

test('CRLF: a damaged block is put back with its original bytes', () => {
  const raw = '<!-- agent-mut:spec\r\n{"version":9';
  const split = splitIssueBody(`Text.\r\n\r\n${raw}\r\n\r\nMore.`);
  assert.deepEqual(split, { text: 'Text.\n\nMore.', block: { state: 'damaged', raw } });
  assert.equal(joinDamagedBody(split.text, raw), `Text.\n\nMore.\n\n${raw}`);
});

test('a marked comment at the very end of editor text is dropped, closed or not', () => {
  assert.equal(dropTrailingBlock(joinIssueBody('Text.', some, false)), 'Text.');
  assert.equal(dropTrailingBlock('Text.\n\n<!-- agent-mut:spec\n{"version'), 'Text.');
  assert.equal(dropTrailingBlock('<!-- agent-mut:spec -->\n'), '');
  const quoted = 'Text.\n\n<!-- agent-mut:spec\n-->\n\nMore.';
  assert.equal(dropTrailingBlock(quoted), quoted);
  assert.equal(dropTrailingBlock('<!-- a note -->'), '<!-- a note -->');
});
