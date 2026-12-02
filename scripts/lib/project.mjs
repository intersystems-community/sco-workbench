// Reading and writing the project's version files, and asking git about HEAD.
import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { withVersion, withLockVersion } from './version.mjs';

export const REPO_ROOT = resolve(new URL('../..', import.meta.url).pathname);

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
// 2-space JSON with a trailing newline: the same format npm writes.
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

/** { rootPkg, workspaces, workspacePkgs: { name: pkg }, lock } */
export function readVersionFiles(root) {
  const rootPkg = readJson(join(root, 'package.json'));
  const workspaces = rootPkg.workspaces ?? [];
  const workspacePkgs = Object.fromEntries(workspaces.map((ws) => [ws, readJson(join(root, ws, 'package.json'))]));
  const lock = readJson(join(root, 'package-lock.json'));
  return { rootPkg, workspaces, workspacePkgs, lock };
}

/** Every place a version is recorded, for the consistency check. */
export function versionEntries({ rootPkg, workspaces, workspacePkgs, lock }) {
  return [
    { where: 'package.json', version: rootPkg.version },
    ...workspaces.map((ws) => ({ where: `${ws}/package.json`, version: workspacePkgs[ws].version })),
    { where: 'package-lock.json', version: lock.version },
    { where: 'package-lock.json (root package)', version: lock.packages?.['']?.version },
    ...workspaces.map((ws) => ({ where: `package-lock.json (${ws})`, version: lock.packages?.[ws]?.version })),
  ];
}

/** Paths, relative to root, of every file writeVersion touches. */
export const versionFilePaths = (workspaces) => ['package.json', ...workspaces.map((ws) => `${ws}/package.json`), 'package-lock.json'];

export function writeVersion(root, version) {
  const files = readVersionFiles(root);
  writeJson(join(root, 'package.json'), withVersion(files.rootPkg, version));
  for (const ws of files.workspaces) writeJson(join(root, ws, 'package.json'), withVersion(files.workspacePkgs[ws], version));
  writeJson(join(root, 'package-lock.json'), withLockVersion(files.lock, version, files.workspaces));
}

export function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/**
 * { sha, dirty, tags } for HEAD, or null when `root` is not the top of a git checkout.
 * null is the normal case in the Docker build (.dockerignore drops .git, and the image
 * has no git) and in a GitHub ZIP, so it is not an error. The top-level check stops a
 * ZIP unpacked inside some other repo from showing that repo's commit.
 */
export function readGitState(root) {
  let top;
  try {
    top = git(root, ['rev-parse', '--show-toplevel']);
  } catch {
    return null; // git not installed, or not a git checkout
  }
  if (realpathSync(top) !== realpathSync(root)) return null;
  return {
    sha: git(root, ['rev-parse', '--short', 'HEAD']),
    // Tracked files only: the generated version file and other untracked scratch do not count.
    dirty: git(root, ['status', '--porcelain', '--untracked-files=no']) !== '',
    tags: git(root, ['tag', '--points-at', 'HEAD']).split('\n').filter(Boolean),
  };
}

/** The value after `--name` or in `--name=value`, else undefined. */
export function argValue(argv, name) {
  const inline = argv.find((a) => a.startsWith(`${name}=`));
  if (inline !== undefined) return inline.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}
