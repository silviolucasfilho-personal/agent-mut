// A sync over what was posted before local paths were replaced. It has a file of its own: the paths to replace are
// named once for the whole process, so nothing here may name them before the first sync.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { useProjectPaths } from '../src/core/local-paths.ts';
import { Store } from '../src/core/store.ts';
import { withoutLocalPaths } from '../src/github/pathless.ts';
import { syncAll } from '../src/github/sync.ts';
import { FakeGitHub, tempProject } from './helpers.ts';

test('full paths on GitHub and hashes over them: nothing is written, and no local text or spec changes', async () => {
  const fake = new FakeGitHub();
  const store = new Store(tempProject());
  const spec = store.createSpec({ title: 'Login', body: `See ${store.projectDir}/src/a.ts.` });
  store.saveSpec({ ...store.getSpec(spec.id)!, humanNeeded: `failed in ${store.projectDir}/src` });
  await syncAll(store, fake);
  const issue = fake.issues.find((found) => found.title === 'Login')!;
  assert.ok(issue.body.includes(store.projectDir));
  const local = store.getSpec(spec.id)!;
  const remote = JSON.stringify([fake.issues, fake.remoteComments]);

  useProjectPaths(store.projectDir);
  const github = withoutLocalPaths(fake);
  for (let round = 0; round < 2; round++) {
    const changed: string[] = [];
    await syncAll(store, github, { record: (found) => void changed.push(found.id) });
    assert.deepEqual(changed, []);
  }
  assert.equal(JSON.stringify([fake.issues, fake.remoteComments]), remote);
  const after = store.getSpec(spec.id)!;
  assert.deepEqual(
    [after.title, after.body, after.humanNeeded, after.updatedAt, after.theirs, after.dirty],
    [local.title, local.body, local.humanNeeded, local.updatedAt, undefined, false],
  );
  // Only the copy of the hash here is brought up to date.
  assert.notEqual(after.seen!.local.hash, local.seen!.local.hash);
});
