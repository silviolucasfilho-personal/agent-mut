// The fixtures of the owner's files are ones the app reads: each shows up where its reader is still there. When a
// reader is removed, the same fixture must no longer show up, and its test here turns into that check.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { viewsDir } from '../src/core/views.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, settle, tempProject, workspace } from './helpers.ts';
import { CUSTOMIZATION_NAME, VIEWS_ISSUE_BODY, writeStoredCustomization } from './owner-files.ts';

test('the fixture of a stored customization is one the app shows', async () => {
  const dir = tempProject();
  writeStoredCustomization(new Store(dir).dir);
  const { surfaces } = workspace({ dir });
  await settle();
  assert.ok(JSON.stringify(surfaces.snapshot()).includes(CUSTOMIZATION_NAME));
});

// No sync reads the views issue any more, so what it holds is not restored.
test('the fixture of a views issue is neither restored nor shown in a new workspace', async () => {
  const github = new FakeGitHub();
  await github.createIssue({ title: 'agent-mut views', body: VIEWS_ISSUE_BODY, labels: ['agent-mut:views'] });
  const { store, surfaces } = workspace({ github });
  await syncAll(store, github, { restore: true });
  await settle();
  assert.ok(!JSON.stringify(surfaces.snapshot()).includes(CUSTOMIZATION_NAME));
  assert.equal(existsSync(viewsDir(store.dir)), false);
});
