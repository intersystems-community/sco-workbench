#!/usr/bin/env node
// CI check (job release-version). Fails when:
//   - the version differs between package.json, the workspaces and package-lock.json;
//   - a pipeline that is not for a tag has a plain X.Y.Z (it must be X.Y.Z+dev);
//   - a tag pipeline's tag is not v + the package.json version.
//   node scripts/check-version.mjs --tag="$CI_COMMIT_TAG" [--root <repo dir>]
import { REPO_ROOT, argValue, readVersionFiles, versionEntries } from './lib/project.mjs';
import { consistencyErrors, versionErrors } from './lib/version.mjs';

function main(argv) {
  const root = argValue(argv, '--root') ?? REPO_ROOT;
  const tag = argValue(argv, '--tag') ?? '';
  const files = readVersionFiles(root);
  const errors = [
    ...consistencyErrors(versionEntries(files)),
    ...versionErrors({ version: files.rootPkg.version, tag }),
  ];
  if (errors.length > 0) {
    for (const e of errors) console.error(`check-version: ${e}`);
    return 1;
  }
  console.log(`check-version: OK, ${files.rootPkg.version}${tag ? ` matches tag ${tag}` : ''}`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
