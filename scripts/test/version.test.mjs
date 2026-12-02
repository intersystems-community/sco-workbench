// Unit tests for scripts/lib/version.mjs (pure functions, no git, no files).
// Run: npm run test:scripts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRelease, isRelease, isDev, baseOf, devOf, compareRelease,
  displayVersion, renderVersionModule, withVersion, withLockVersion,
  consistencyErrors, versionErrors, nextReleaseErrors,
} from '../lib/version.mjs';

test('parseRelease accepts plain X.Y.Z only', () => {
  assert.deepEqual(parseRelease('1.10.0'), [1, 10, 0]);
  for (const bad of ['1.0', '1.0.0.0', 'v1.0.0', '01.0.0', '1.0.0-rc.1', '1.0.0+dev', '', null, undefined, 1]) {
    assert.equal(parseRelease(bad), null, String(bad));
  }
});

test('isRelease / isDev / baseOf / devOf', () => {
  assert.equal(isRelease('1.2.3'), true);
  assert.equal(isRelease('1.2.3+dev'), false);
  assert.equal(isDev('1.2.3+dev'), true);
  assert.equal(isDev('1.2.3'), false);
  assert.equal(isDev('1.2+dev'), false);
  assert.equal(isDev('1.2.3+build'), false);
  assert.equal(baseOf('1.2.3+dev'), '1.2.3');
  assert.equal(baseOf('1.2.3'), '1.2.3');
  assert.equal(devOf('1.2.3'), '1.2.3+dev');
});

test('compareRelease compares numerically, not as text', () => {
  assert.equal(compareRelease('1.10.0', '1.9.9'), 1);
  assert.equal(compareRelease('1.0.1', '1.0.1'), 0);
  assert.equal(compareRelease('0.9.0', '1.0.0'), -1);
  assert.throws(() => compareRelease('1.0', '1.0.0'), /not a release version/);
});

test('displayVersion: no git (container, ZIP) shows package.json as is', () => {
  assert.equal(displayVersion('1.1.0', null), '1.1.0');
  assert.equal(displayVersion('1.1.0+dev', null), '1.1.0+dev');
});

test('displayVersion: exactly on the clean release tag shows the plain number', () => {
  assert.equal(displayVersion('1.1.0', { sha: 'a1b2c3d', dirty: false, tags: ['v1.1.0'] }), '1.1.0');
});

test('displayVersion: anything else adds the commit, and "modified" for local edits', () => {
  const git = { sha: '4e5f6a7', dirty: false, tags: [] };
  assert.equal(displayVersion('1.1.0+dev', git), '1.1.0+dev (4e5f6a7)');
  assert.equal(displayVersion('1.1.0+dev', { ...git, dirty: true }), '1.1.0+dev (4e5f6a7, modified)');
  // On the release tag but with local edits: not the release any more.
  assert.equal(displayVersion('1.1.0', { ...git, dirty: true, tags: ['v1.1.0'] }), '1.1.0 (4e5f6a7, modified)');
  // A release number whose tag is missing or different.
  assert.equal(displayVersion('1.1.0', { ...git, tags: ['v1.0.0'] }), '1.1.0 (4e5f6a7)');
});

test('renderVersionModule emits a safely quoted TS constant', () => {
  const src = renderVersionModule("1.1.0+dev (4e5f6a7, modified)");
  assert.match(src, /export const APP_VERSION = "1\.1\.0\+dev \(4e5f6a7, modified\)";\n$/);
  assert.match(renderVersionModule("it's \"x\""), /APP_VERSION = "it's \\"x\\"";/);
});

test('withVersion / withLockVersion return new objects and leave the input untouched', () => {
  const pkg = Object.freeze({ name: 'a', version: '1.0.0', private: true });
  const next = withVersion(pkg, '1.1.0');
  assert.deepEqual(next, { name: 'a', version: '1.1.0', private: true });
  assert.deepEqual(Object.keys(next), ['name', 'version', 'private']);

  const lock = {
    name: 'a', version: '1.0.0', lockfileVersion: 3,
    packages: {
      '': { name: 'a', version: '1.0.0' },
      backend: { name: '@a/backend', version: '1.0.0' },
      frontend: { name: '@a/frontend', version: '1.0.0' },
      'node_modules/x': { version: '9.9.9' },
    },
  };
  const before = JSON.stringify(lock);
  const out = withLockVersion(lock, '1.1.0', ['backend', 'frontend']);
  assert.equal(JSON.stringify(lock), before);
  assert.equal(out.version, '1.1.0');
  assert.equal(out.packages[''].version, '1.1.0');
  assert.equal(out.packages.backend.version, '1.1.0');
  assert.equal(out.packages.frontend.version, '1.1.0');
  assert.equal(out.packages['node_modules/x'].version, '9.9.9');
  assert.throws(() => withLockVersion(lock, '1.1.0', ['missing']), /no "missing" entry/);
});

test('consistencyErrors names every file when they disagree', () => {
  assert.deepEqual(consistencyErrors([{ where: 'a', version: '1.0.0' }, { where: 'b', version: '1.0.0' }]), []);
  const [err] = consistencyErrors([{ where: 'package.json', version: '1.0.0' }, { where: 'backend/package.json', version: '0.1.0' }]);
  assert.match(err, /package\.json: 1\.0\.0/);
  assert.match(err, /backend\/package\.json: 0\.1\.0/);
});

test('versionErrors: between releases the version must end in +dev', () => {
  assert.deepEqual(versionErrors({ version: '1.1.0+dev', tag: '' }), []);
  assert.match(versionErrors({ version: '1.1.0', tag: '' })[0], /must end in \+dev/);
  assert.match(versionErrors({ version: 'banana', tag: '' })[0], /must end in \+dev/);
});

test('versionErrors: a tag must be v + the plain release number', () => {
  assert.deepEqual(versionErrors({ version: '1.1.0', tag: 'v1.1.0' }), []);
  assert.match(versionErrors({ version: '1.1.0', tag: 'v1.1.1' })[0], /does not match/);
  assert.match(versionErrors({ version: '1.1.0', tag: '1.1.0' })[0], /does not match/);
  assert.match(versionErrors({ version: '1.1.0+dev', tag: 'v1.1.0' })[0], /plain X\.Y\.Z/);
});

test('nextReleaseErrors: must be plain X.Y.Z and greater than the current base', () => {
  assert.deepEqual(nextReleaseErrors('1.0.0+dev', '1.0.1'), []);
  assert.deepEqual(nextReleaseErrors('1.0.0+dev', '2.0.0'), []);
  assert.deepEqual(nextReleaseErrors('0.1.0', '1.0.0'), []);
  assert.match(nextReleaseErrors('1.0.0+dev', '1.0.0')[0], /greater than 1\.0\.0/);
  assert.match(nextReleaseErrors('1.2.0+dev', '1.1.9')[0], /greater than 1\.2\.0/);
  assert.match(nextReleaseErrors('1.0.0+dev', 'v1.1.0')[0], /plain X\.Y\.Z/);
  assert.match(nextReleaseErrors('1.0.0+dev', '1.1.0-rc.1')[0], /plain X\.Y\.Z/);
  assert.match(nextReleaseErrors('1.0.0+dev', undefined)[0], /plain X\.Y\.Z/);
  assert.match(nextReleaseErrors('garbage', '1.0.0')[0], /current version "garbage"/);
});
