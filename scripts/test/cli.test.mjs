// Tests for the three version CLIs against throwaway git repos:
//   scripts/write-version.mjs, scripts/check-version.mjs, scripts/release.mjs
// Run: npm run test:scripts
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const SCRIPTS = new URL('..', import.meta.url).pathname;
const GENERATED = 'frontend/src/app/core/version.generated.ts';

// Isolate git from the developer's own config (signing, hooks, default branch).
const emptyConfig = join(mkdtempSync(join(tmpdir(), 'gitcfg-')), 'config');
writeFileSync(emptyConfig, '');
const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
};

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();
const run = (script, args, cwd) => spawnSync('node', [join(SCRIPTS, script), ...args], { cwd, env: ENV, encoding: 'utf8' });
const json = (dir, file) => JSON.parse(readFileSync(join(dir, file), 'utf8'));

function writeProject(dir, version) {
  const pkg = (name, extra = {}) => JSON.stringify({ name, version, private: true, ...extra }, null, 2) + '\n';
  mkdirSync(join(dir, 'backend'), { recursive: true });
  mkdirSync(join(dir, 'frontend'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), pkg('root', { workspaces: ['backend', 'frontend'] }));
  writeFileSync(join(dir, 'backend/package.json'), pkg('@t/backend'));
  writeFileSync(join(dir, 'frontend/package.json'), pkg('@t/frontend'));
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({
    name: 'root', version, lockfileVersion: 3, requires: true,
    packages: {
      '': { name: 'root', version, workspaces: ['backend', 'frontend'] },
      backend: { name: '@t/backend', version },
      frontend: { name: '@t/frontend', version },
      'node_modules/@t/backend': { resolved: 'backend', link: true },
    },
  }, null, 2) + '\n');
  writeFileSync(join(dir, '.gitignore'), `${GENERATED}\n`);
}

/** A repo with `main` pushed to a bare `origin`, like a fresh clone. */
function makeRepo(version = '1.0.0+dev') {
  const base = mkdtempSync(join(tmpdir(), 'release-'));
  const origin = join(base, 'origin.git');
  const work = join(base, 'work');
  git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  mkdirSync(work);
  git(work, 'init', '-q', '-b', 'main');
  writeProject(work, version);
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'init');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '-q', '-u', 'origin', 'main');
  return { base, origin, work };
}

describe('write-version.mjs', () => {
  const read = (dir) => readFileSync(join(dir, GENERATED), 'utf8');

  test('dev build in a git checkout: version plus commit', () => {
    const { work } = makeRepo('1.0.0+dev');
    const r = run('write-version.mjs', ['--root', work]);
    assert.equal(r.status, 0, r.stderr);
    const sha = git(work, 'rev-parse', '--short', 'HEAD');
    assert.match(read(work), new RegExp(`APP_VERSION = "1\\.0\\.0\\+dev \\(${sha}\\)"`));
  });

  test('uncommitted edits add "modified"; the generated file itself does not', () => {
    const { work } = makeRepo('1.0.0+dev');
    assert.equal(run('write-version.mjs', ['--root', work]).status, 0);
    assert.doesNotMatch(read(work), /modified/);
    writeFileSync(join(work, 'backend/package.json'), readFileSync(join(work, 'backend/package.json'), 'utf8') + ' ');
    assert.equal(run('write-version.mjs', ['--root', work]).status, 0);
    assert.match(read(work), /, modified\)"/);
  });

  test('on the clean release tag: plain number', () => {
    const { work } = makeRepo('1.1.0');
    git(work, 'tag', '-a', 'v1.1.0', '-m', 'v1.1.0');
    assert.equal(run('write-version.mjs', ['--root', work]).status, 0);
    assert.match(read(work), /APP_VERSION = "1\.1\.0";/);
  });

  test('no .git (Docker build context, GitHub ZIP): package.json as is', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nogit-'));
    writeProject(dir, '1.1.0+dev');
    const r = run('write-version.mjs', ['--root', dir], tmpdir());
    assert.equal(r.status, 0, r.stderr);
    assert.match(read(dir), /APP_VERSION = "1\.1\.0\+dev";/);
  });

  test('a ZIP unpacked inside some OTHER git repo does not borrow its commit', () => {
    const { work } = makeRepo('9.9.9+dev');
    const nested = join(work, 'unzipped');
    mkdirSync(nested);
    writeProject(nested, '1.1.0+dev');
    assert.equal(run('write-version.mjs', ['--root', nested]).status, 0);
    assert.match(read(nested), /APP_VERSION = "1\.1\.0\+dev";/);
  });

  test('leaves the file untouched when nothing changed (no dev-server rebuild loop)', () => {
    const { work } = makeRepo('1.0.0+dev');
    run('write-version.mjs', ['--root', work]);
    const before = statSync(join(work, GENERATED)).mtimeMs;
    const r = run('write-version.mjs', ['--root', work]);
    assert.match(r.stdout, /unchanged/);
    assert.equal(statSync(join(work, GENERATED)).mtimeMs, before);
  });

  test('an invalid package.json version fails the build with a clear message', () => {
    const { work } = makeRepo('1.0');
    const r = run('write-version.mjs', ['--root', work]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /"1\.0" is not a valid version/);
    assert.equal(existsSync(join(work, GENERATED)), false);
  });
});

describe('check-version.mjs', () => {
  test('between releases: passes on +dev, fails on a plain number', () => {
    assert.equal(run('check-version.mjs', ['--root', makeRepo('1.0.0+dev').work, '--tag=']).status, 0);
    const r = run('check-version.mjs', ['--root', makeRepo('1.0.0').work, '--tag=']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /must end in \+dev/);
  });

  test('on a tag: the tag must match package.json', () => {
    const { work } = makeRepo('1.1.0');
    assert.equal(run('check-version.mjs', ['--root', work, '--tag=v1.1.0']).status, 0);
    const r = run('check-version.mjs', ['--root', work, '--tag=v1.2.0']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /does not match/);
  });

  test('fails when the package files disagree', () => {
    const { work } = makeRepo('1.0.0+dev');
    const fe = json(work, 'frontend/package.json');
    writeFileSync(join(work, 'frontend/package.json'), JSON.stringify({ ...fe, version: '0.1.0' }, null, 2) + '\n');
    const r = run('check-version.mjs', ['--root', work, '--tag=']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /frontend\/package\.json: 0\.1\.0/);
  });
});

describe('release.mjs', () => {
  test('happy path: release commit, annotated tag, then the +dev commit', () => {
    const { work } = makeRepo('1.0.0+dev');
    const r = run('release.mjs', ['1.0.1', '--root', work]);
    assert.equal(r.status, 0, r.stderr);

    assert.deepEqual(git(work, 'log', '--format=%s', '-3').split('\n'), ['Start 1.0.1+dev', 'Release 1.0.1', 'init']);
    assert.equal(git(work, 'cat-file', '-t', 'v1.0.1'), 'tag');
    assert.equal(git(work, 'rev-parse', 'v1.0.1^{commit}'), git(work, 'rev-parse', 'HEAD~1'));

    // The tagged commit carries the plain number everywhere...
    const atTag = (file) => JSON.parse(git(work, 'show', `v1.0.1:${file}`));
    for (const f of ['package.json', 'backend/package.json', 'frontend/package.json']) assert.equal(atTag(f).version, '1.0.1');
    const lockAtTag = atTag('package-lock.json');
    assert.equal(lockAtTag.version, '1.0.1');
    assert.equal(lockAtTag.packages.frontend.version, '1.0.1');
    // ...and main moves on to +dev.
    assert.equal(json(work, 'package.json').version, '1.0.1+dev');
    assert.equal(json(work, 'package-lock.json').packages.backend.version, '1.0.1+dev');
    assert.equal(git(work, 'status', '--porcelain'), '');
    // Nothing is pushed: the developer pushes with --follow-tags.
    assert.match(r.stdout, /git push --follow-tags origin main/);
    assert.equal(git(work, 'ls-remote', '--tags', 'origin'), '');
    // Formatting is preserved: 2-space JSON with a trailing newline.
    assert.match(readFileSync(join(work, 'package.json'), 'utf8'), /^\{\n  "name": "root",\n  "version": "1\.0\.1\+dev",[\s\S]*\}\n$/);
  });

  test('--dry-run changes nothing', () => {
    const { work } = makeRepo('1.0.0+dev');
    const head = git(work, 'rev-parse', 'HEAD');
    const r = run('release.mjs', ['1.1.0', '--dry-run', '--root', work]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /dry run/i);
    assert.equal(git(work, 'rev-parse', 'HEAD'), head);
    assert.equal(git(work, 'tag'), '');
    assert.equal(json(work, 'package.json').version, '1.0.0+dev');
  });

  const refuses = (name, setup, message, version = '1.1.0') => test(`refuses: ${name}`, () => {
    const repo = makeRepo('1.0.0+dev');
    setup(repo);
    const head = git(repo.work, 'rev-parse', 'HEAD');
    // Compare after the release's own fetch, so a tag pulled from the remote is in "before".
    git(repo.work, 'fetch', '-q', '--tags', 'origin');
    const tags = () => git(repo.work, 'for-each-ref', 'refs/tags');
    const tagsBefore = tags();
    const r = run('release.mjs', [version, '--root', repo.work]);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, message);
    assert.equal(git(repo.work, 'rev-parse', 'HEAD'), head, 'no commit made');
    assert.equal(tags(), tagsBefore, 'no tag made');
  });

  refuses('no version given', () => {}, /plain X\.Y\.Z/, '');
  refuses('a version that is not greater', () => {}, /greater than 1\.0\.0/, '1.0.0');
  refuses('not on main', ({ work }) => git(work, 'switch', '-q', '-c', 'feature/x'), /on "feature\/x", not "main"/);
  refuses('uncommitted changes', ({ work }) => writeFileSync(join(work, 'package.json'), readFileSync(join(work, 'package.json'), 'utf8') + ' '),
    /uncommitted changes/);
  refuses('the tag already exists locally', ({ work }) => git(work, 'tag', 'v1.1.0'), /tag v1\.1\.0 already exists/);
  refuses('the tag already exists on the remote', ({ base, origin }) => {
    const other = join(base, 'other');
    git(base, 'clone', '-q', origin, other);
    git(other, 'tag', 'v1.1.0');
    git(other, 'push', '-q', 'origin', 'v1.1.0');
  }, /tag v1\.1\.0 already exists/);
  refuses('main is behind origin/main', ({ base, origin }) => {
    const other = join(base, 'other');
    git(base, 'clone', '-q', origin, other);
    git(other, 'commit', '-q', '--allow-empty', '-m', 'someone else');
    git(other, 'push', '-q', 'origin', 'main');
  }, /behind origin\/main/);
  refuses('the package files disagree', ({ work }) => {
    const be = json(work, 'backend/package.json');
    writeFileSync(join(work, 'backend/package.json'), JSON.stringify({ ...be, version: '0.1.0' }, null, 2) + '\n');
    git(work, 'commit', '-q', '-am', 'drift');
    git(work, 'push', '-q');
  }, /backend\/package\.json: 0\.1\.0/);
});
