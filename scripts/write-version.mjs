#!/usr/bin/env node
// Writes frontend/src/app/core/version.generated.ts, the version the sidebar shows.
// Runs automatically before the frontend's dev, start, watch, build and test scripts.
//   node scripts/write-version.mjs [--root <repo dir>]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { REPO_ROOT, argValue, readGitState } from './lib/project.mjs';
import { displayVersion, isDev, isRelease, renderVersionModule } from './lib/version.mjs';

const OUTPUT = 'frontend/src/app/core/version.generated.ts';

function main(argv) {
  const root = argValue(argv, '--root') ?? REPO_ROOT;
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (!isRelease(version) && !isDev(version)) {
    console.error(`write-version: package.json version "${version}" is not a valid version (X.Y.Z or X.Y.Z+dev).`);
    return 1;
  }
  const display = displayVersion(version, readGitState(root));
  const content = renderVersionModule(display);
  const out = join(root, OUTPUT);
  // Rewrite only on change, so `ng serve` does not rebuild for nothing.
  if (existsSync(out) && readFileSync(out, 'utf8') === content) {
    console.log(`write-version: ${display} (unchanged)`);
    return 0;
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, content);
  console.log(`write-version: ${display}`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
