import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRedactor, editable, free, isSecretName } from '../src/api/redact.ts';
import { tempProject } from './helpers.ts';

function redactor(env: Record<string, string> = {}, meta?: unknown): { dir: string; clean: (value: unknown) => any } {
  const dir = tempProject();
  if (meta) {
    mkdirSync(join(dir, '.agent-mut'));
    writeFileSync(join(dir, '.agent-mut', 'meta.json'), JSON.stringify(meta));
  }
  return { dir, clean: createRedactor({ projectDir: dir, env: { PWD: dir, HOME: homedir(), ...env } }) };
}

test('a name is secret by its last word', () => {
  for (const name of ['GITHUB_TOKEN', 'apiKey', 'APIKey', 'db.password', 'AWS_ACCESS_KEY', 'sshKey', 'SESSION-COOKIE']) assert.equal(isSecretName(name), true, name);
  for (const name of ['maxTokens', 'tokenBudget', 'author', 'GIT_AUTHOR_NAME', 'sortKey']) assert.equal(isSecretName(name), false, name);
  assert.equal(isSecretName('SORT_KEY', true), true);
});

test('secret-named values and other long environment values are replaced; ordinary data stays', () => {
  const { clean } = redactor(
    { MY_TOKEN: 'dummy-secret', OTHER_VALUE: 'dummy-ordinary-value', SHORT_PIN_PASSWORD: '123', GIT_AUTHOR_NAME: 'Ada Lovelace', FLAG_AUTH: 'none', LANG: 'en_US.UTF-8' },
    { apiKey: 'dummy-config-key', maxTokens: 'twelve-thousand', service: { env: { REGION: 'dummy-region-value' } } },
  );
  assert.equal(clean('a dummy-secret b dummy-ordinary-value c dummy-config-key d dummy-region-value'), 'a [redacted] b [redacted] c [redacted] d [redacted]');
  const kept = ['Ada Lovelace', 'none', '1', '123', 'en_US.UTF-8', 'twelve-thousand', 'claude-sonnet-5', 'sortKey'];
  assert.deepEqual(clean(kept), kept);
  assert.deepEqual(clean({ tokenBudget: 20000, on: true, 'dummy-secret': 1 }), { tokenBudget: 20000, on: true, '[redacted]': 1 });
});

test('a secret that looks like a path but is none is still replaced', () => {
  const { clean } = redactor({ SIGNING_SECRET: '/dummy/not-a-file' });
  assert.equal(clean('it is /dummy/not-a-file here'), 'it is [redacted] here');
});

test('paths under the root become relative and every other local path [path]', () => {
  const { dir, clean } = redactor();
  assert.equal(clean(`${dir}/docs/a.md`), 'docs/a.md');
  assert.equal(clean(`in ${dir}.`), 'in ..');
  assert.equal(clean(join(homedir(), 'notes', 'a.txt')), '[path]');
  assert.equal(clean('see /opt/tool/bin and file:///etc/hosts'), 'see [path] and [path]');
  assert.equal(clean('C:\\Users\\ada\\a.txt'), '[path]');
  const stays = 'GET /api/board, https://example.test/opt/x and **/package.json or .github/**';
  assert.equal(clean(free(stays)), stays);
  // A field the server builds holds no absolute path at all, whether or not it exists.
  assert.equal(clean('run /nowhere/tool'), 'run [path]');
  assert.equal(clean(free('run /nowhere/tool')), 'run /nowhere/tool');
});

test('a path after a flag, an escape, a colour code or a redirection is replaced', () => {
  const { dir, clean } = redactor();
  const home = join(homedir(), 'lib');
  const cases: Array<[string, string]> = [
    ['cc -I/opt/include', 'cc -I[path]'],
    ['["cc","-I/opt/include"]', '["cc","-I[path]"]'],
    [`cc -I${home}`, 'cc -I[path]'],
    [`cc -I${dir}/x`, 'cc -Ix'],
    ['\x1b[31m/opt/a\x1b[0m', '\x1b[31m[path]\x1b[0m'],
    [`\x1b[31m${home}`, '\x1b[31m[path]'],
    ['"one\\n/opt/a"', '"one\\n[path]"'],
    ['run >/opt/out.log', 'run >[path]'],
    ['run 2>/var/log/x', 'run 2>[path]'],
    ['run </etc/x', 'run <[path]'],
  ];
  for (const [text, expected] of cases) {
    assert.equal(clean(text), expected, text);
    assert.equal(clean(free(text)), expected, text);
  }
});

test('a path with a space is replaced as a whole, and what follows a path stays', () => {
  const { clean } = redactor();
  assert.equal(clean('/Volumes/My Disk/key'), '[path]');
  assert.equal(clean(free('at /usr/My Backup Disk/key now')), 'at [path] now');
  assert.equal(clean(join(homedir(), 'Application Support', 'key')), '[path]');
  assert.equal(clean('C:\\Program Files\\tool.exe'), '[path]');
  assert.equal(clean('cp /opt/a src/b'), 'cp [path] src/b');
});

test('editable text that was changed says so, and every absolute path in it counts', () => {
  const { clean } = redactor();
  assert.deepEqual(clean({ commands: editable('/nowhere/tool') }), { commands: '[path]', redacted: true });
  assert.deepEqual(clean({ commands: editable('npm test') }), { commands: 'npm test' });
});

test('an item whose free text was changed says so', () => {
  const { clean } = redactor({ MY_TOKEN: 'dummy-secret' });
  assert.deepEqual(clean({ id: 's1', body: free('dummy-secret'), list: [{ text: free('fine') }, { text: free('at /opt/x') }], lines: free(['dummy-secret']) }), {
    id: 's1',
    body: '[redacted]',
    list: [{ text: 'fine' }, { text: 'at [path]', redacted: true }],
    lines: ['[redacted]'],
    redacted: true,
  });
});
