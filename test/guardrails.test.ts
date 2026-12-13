import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_GUARDRAILS, checkGuardrails, effectiveGuardrails, matchesProtected, readGuardrails } from '../src/guardrails/check.ts';
import type { ChangedFile } from '../src/guardrails/check.ts';
import { defaultFlow, normalizeFlow } from '../src/core/flow.ts';
import { FakeGitHub, workspace } from './helpers.ts';

const file = (path: string, added = 1, removed = 0): ChangedFile => ({ path, added, removed });
const many = (count: number, added = 1): ChangedFile[] => Array.from({ length: count }, (_, i) => file(`src/f${i}.ts`, added));

function team(user: string): FakeGitHub {
  const github = new FakeGitHub();
  github.permissions.clear();
  for (const [login, permission] of [['alice', 'admin'], ['carol', 'write']] as const) github.permissions.set(login, permission);
  github.user = user;
  return github;
}

test('the defaults protect .github/, lock files and the guardrail code, and allow 50 files and 1000 lines', () => {
  assert.deepEqual(DEFAULT_GUARDRAILS.protectedPaths, ['.github/', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'src/guardrails/']);
  assert.deepEqual(DEFAULT_GUARDRAILS.sizeLimits, { maxFiles: 50, maxLines: 1000 });
  assert.deepEqual(checkGuardrails([file('src/app.ts', 10, 5)], DEFAULT_GUARDRAILS), []);
});

test('paths match as directory prefixes, files and globs', () => {
  assert.equal(matchesProtected('.github/workflows/ci.yml', '.github/'), true);
  assert.equal(matchesProtected('.githubx/a', '.github/'), false);
  assert.equal(matchesProtected('package-lock.json', 'package-lock.json'), true);
  assert.equal(matchesProtected('web/package-lock.json', 'package-lock.json'), false);
  assert.equal(matchesProtected('web/package-lock.json', '**/package-lock.json'), true);
  assert.equal(matchesProtected('package-lock.json', '**/package-lock.json'), true);
  assert.equal(matchesProtected('a.lock', '*.lock'), true);
  assert.equal(matchesProtected('sub/a.lock', '*.lock'), false);
  assert.equal(matchesProtected('infra/x.tf', 'infra/*.tf'), true);
  assert.equal(matchesProtected('infra/deep/x.tf', 'infra/*.tf'), false);
  assert.equal(matchesProtected('a/b', 'a?b'), false);
  assert.equal(matchesProtected('axb', 'a?b'), true);
  assert.equal(matchesProtected('src/guardrails/check.ts', 'src/guardrails/'), true);
});

test('a protected path, a rename out of one and a deletion are blocked, and the path is named', () => {
  const [touched] = checkGuardrails([file('.github/workflows/ci.yml'), file('src/a.ts')], DEFAULT_GUARDRAILS);
  assert.match(touched!, /protected path `\.github\/workflows\/ci\.yml`/);
  // A rename shows as the old path (removed) and the new one (added).
  assert.equal(checkGuardrails([file('docs/ci.yml', 3, 0), file('.github/workflows/ci.yml', 0, 3)], DEFAULT_GUARDRAILS).length, 1);
  assert.match(checkGuardrails([file('yarn.lock', 0, 40)], DEFAULT_GUARDRAILS)[0]!, /`yarn\.lock`/);
  assert.match(checkGuardrails([file('pnpm-lock.yaml'), file('package-lock.json')], DEFAULT_GUARDRAILS)[0]!, /protected paths `pnpm-lock\.yaml`, `package-lock\.json`/);
});

test('.github/ stays protected when an admin removes it from the list', () => {
  const stored = readGuardrails({ protectedPaths: ['yarn.lock'] });
  assert.deepEqual(effectiveGuardrails(stored).protectedPaths, ['.github/', 'yarn.lock']);
  assert.equal(checkGuardrails([file('.github/a.yml')], stored).length, 1);
});

test('a size at the limit is allowed; over it by files or by lines is blocked', () => {
  const limits = { protectedPaths: [], sizeLimits: { maxFiles: 50, maxLines: 1000 } };
  assert.deepEqual(checkGuardrails(many(50), limits), []);
  assert.deepEqual(checkGuardrails([file('a.ts', 600, 400)], limits), []);
  const files = checkGuardrails(many(51), limits);
  assert.equal(files.length, 1);
  assert.match(files[0]!, /51 files and 51 lines \(added plus removed\); the limit is 50 files and 1000 lines/);
  assert.match(checkGuardrails([file('a.ts', 600, 401)], limits)[0]!, /1 file and 1001 lines.*limit is 50 files and 1000 lines/);
});

test('a binary file counts as a file with no lines', () => {
  const limits = { protectedPaths: [], sizeLimits: { maxFiles: 1, maxLines: 5 } };
  assert.deepEqual(checkGuardrails([file('logo.png', 0, 0)], limits), []);
  assert.equal(checkGuardrails([file('logo.png', 0, 0), file('b.png', 0, 0)], limits).length, 1);
});

test('a change that breaks both rules reports both, the path first', () => {
  const reasons = checkGuardrails([...many(60), file('yarn.lock')], DEFAULT_GUARDRAILS);
  assert.equal(reasons.length, 2);
  assert.match(reasons[0]!, /protected path `yarn\.lock`/);
  assert.match(reasons[1]!, /too large: 61 files/);
});

test('guardrail settings are checked, and a shared flow keeps valid ones', () => {
  assert.deepEqual(readGuardrails({ sizeLimits: { maxFiles: '10' } }).sizeLimits, { maxFiles: 10, maxLines: 1000 });
  for (const bad of [0, -1, 1.5, 'x', null]) assert.throws(() => readGuardrails({ sizeLimits: { maxLines: bad } }), /positive whole number/);
  assert.throws(() => readGuardrails({ protectedPaths: ['../x'] }), /\.\./);
  assert.throws(() => readGuardrails({ protectedPaths: [1] }), /list of/);
  assert.equal(defaultFlow().guardrails, undefined);
  const custom = readGuardrails({ protectedPaths: ['infra/'], sizeLimits: { maxFiles: 5 } });
  assert.deepEqual(normalizeFlow({ columns: [{ title: 'Only' }], guardrails: custom }).guardrails, custom);
  assert.equal(normalizeFlow({ columns: [{ title: 'Only' }], guardrails: { sizeLimits: { maxFiles: -1 } } }).guardrails, undefined);
});

test('only an admin changes the protected paths and the size limits', async () => {
  const member = workspace({ github: team('carol') });
  await member.act('guardrails.save', { protectedPaths: [], sizeLimits: { maxFiles: 9999 } });
  assert.equal(member.store.flow.guardrails, undefined);
  assert.ok(member.store.activity().some((entry) => /Only an admin can change the protected paths and size limits/.test(entry.message)));

  const admin = workspace({ github: team('alice') });
  await admin.act('guardrails.save', { protectedPaths: ['infra/'], sizeLimits: { maxLines: '200' } });
  assert.deepEqual(admin.store.flow.guardrails, { protectedPaths: ['.github/', 'infra/'], sizeLimits: { maxFiles: 50, maxLines: 200 } });
  // A value that is not valid changes nothing.
  await admin.act('guardrails.save', { sizeLimits: { maxFiles: 0 } });
  assert.equal(admin.store.flow.guardrails!.sizeLimits.maxFiles, 50);
});
