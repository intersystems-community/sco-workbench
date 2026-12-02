#!/usr/bin/env node
// Makes a release on main, locally. Nothing is pushed.
//   npm run release -- 1.1.0 [--dry-run]
//
// 1. sets X.Y.Z in package.json, every workspace and package-lock.json, commits "Release X.Y.Z"
// 2. tags that commit vX.Y.Z (annotated)
// 3. sets X.Y.Z+dev the same way, commits "Start X.Y.Z+dev"
// Then push both commits and the tag with: git push --follow-tags origin main
//
// Options for tests: --root <repo dir>, --remote <name> (origin), --branch <name> (main).
import { REPO_ROOT, argValue, git, readVersionFiles, versionEntries, versionFilePaths, writeVersion } from './lib/project.mjs';
import { consistencyErrors, devOf, nextReleaseErrors } from './lib/version.mjs';

function parseArgs(argv) {
  const valueFlags = new Set(['--root', '--remote', '--branch']);
  const positional = argv.filter((a, i) => !a.startsWith('--') && !valueFlags.has(argv[i - 1]));
  return {
    version: positional[0],
    dryRun: argv.includes('--dry-run'),
    root: argValue(argv, '--root') ?? REPO_ROOT,
    remote: argValue(argv, '--remote') ?? 'origin',
    branch: argValue(argv, '--branch') ?? 'main',
  };
}

const tagExistsLocally = (root, tag) => {
  try {
    git(root, ['rev-parse', '-q', '--verify', `refs/tags/${tag}`]);
    return true;
  } catch {
    return false;
  }
};

/** Every reason not to release, collected so the developer can fix them in one go. */
function preflightErrors({ version, root, remote, branch }, files) {
  const versionProblems = [...nextReleaseErrors(files.rootPkg.version, version), ...consistencyErrors(versionEntries(files))];
  if (versionProblems.length > 0) return versionProblems;

  const errors = [];
  const current = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (current !== branch) errors.push(`You are on "${current}", not "${branch}". Releases are made from ${branch}.`);
  if (git(root, ['status', '--porcelain', '--untracked-files=no']) !== '') {
    errors.push('There are uncommitted changes. Commit or stash them first.');
  }
  // Fetch so the remote's tags and branch are current; also fails loudly when offline.
  git(root, ['fetch', '--quiet', '--tags', remote, branch]);
  const tag = `v${version}`;
  if (tagExistsLocally(root, tag)) errors.push(`The tag ${tag} already exists. Pick another version.`);
  const behind = Number(git(root, ['rev-list', '--count', `HEAD..${remote}/${branch}`]));
  if (behind > 0) errors.push(`Your ${branch} is ${behind} commit(s) behind ${remote}/${branch}. Run "git pull" first.`);
  return errors;
}

function commitVersion(root, workspaces, version, message) {
  writeVersion(root, version);
  git(root, ['add', '--', ...versionFilePaths(workspaces)]);
  git(root, ['commit', '--quiet', '-m', message]);
}

function release({ version, root, remote, branch }, workspaces) {
  const start = git(root, ['rev-parse', 'HEAD']);
  const tag = `v${version}`;
  let tagged = false;
  try {
    commitVersion(root, workspaces, version, `Release ${version}`);
    git(root, ['tag', '-a', tag, '-m', tag]);
    tagged = true;
    commitVersion(root, workspaces, devOf(version), `Start ${devOf(version)}`);
  } catch (err) {
    console.error(`release: stopped part-way: ${err.message}`);
    console.error('release: to undo what was done, run:');
    if (tagged) console.error(`  git tag -d ${tag}`);
    console.error(`  git reset --hard ${start}`);
    return 1;
  }
  console.log(`release: made "Release ${version}" (tagged ${tag}) and "Start ${devOf(version)}" on ${branch}.`);
  console.log('release: check them with "git log --oneline -3", then push both commits and the tag:');
  console.log(`  git push --follow-tags ${remote} ${branch}`);
  return 0;
}

function main(argv) {
  const opts = parseArgs(argv);
  const files = readVersionFiles(opts.root);
  let errors;
  try {
    errors = preflightErrors(opts, files);
  } catch (err) {
    errors = [`git failed: ${err.stderr?.toString().trim() || err.message}`];
  }
  if (errors.length > 0) {
    for (const e of errors) console.error(`release: ${e}`);
    return 1;
  }
  if (opts.dryRun) {
    console.log(`release (dry run): would commit "Release ${opts.version}", tag v${opts.version}, `
      + `then commit "Start ${devOf(opts.version)}" on ${opts.branch}. Nothing was changed.`);
    return 0;
  }
  return release(opts, files.workspaces);
}

process.exitCode = main(process.argv.slice(2));
