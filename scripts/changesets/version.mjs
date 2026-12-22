#!/usr/bin/env node

import glob from 'glob';
import { execa } from 'execa';

import {
  getPackageManifest,
  updatePackageManifest,
  listPackages,
} from '../actions/lib/packages.mjs';
import { updateJsr } from './jsr.mjs';

const versionRe = /^\d+\.\d+\.\d+/i;
const execaOpts = { stdio: 'inherit' };

await execa('changeset', ['version'], execaOpts);

// Changesets v3 bumps peer dependents by `patch`, even when it rewrites their
// peer range past the old major (changesets/changesets#2090). Refuse to produce
// such a release; the dependent needs its own `major` changeset.
const isBreakingBump = (from, to) => {
  const [fromMajor, fromMinor] = from.split('.').map(Number);
  const [toMajor, toMinor] = to.split('.').map(Number);
  return toMajor > fromMajor || (fromMajor === 0 && toMinor > fromMinor);
};

const peerRangeViolations = [];
for (const dir of await listPackages()) {
  const after = getPackageManifest(dir);
  const { stdout, failed } = await execa(
    'git',
    ['show', 'HEAD:./package.json'],
    { cwd: dir, reject: false }
  );
  if (failed) continue; // new package, nothing to compare against
  const before = JSON.parse(stdout);
  if (isBreakingBump(before.version, after.version)) continue;
  for (const [name, range] of Object.entries(after.peerDependencies || {})) {
    const previous = (before.peerDependencies || {})[name];
    if (previous !== range) {
      peerRangeViolations.push(
        `${after.name}@${after.version}: peer "${name}" ${previous} -> ${range}`
      );
    }
  }
}
if (peerRangeViolations.length > 0) {
  console.error(
    'Peer ranges changed in a non-major release. Add a `major` changeset for:\n' +
      peerRangeViolations.map(line => `  - ${line}`).join('\n')
  );
  process.exit(1);
}

await execa('pnpm', ['install', '--lockfile-only'], execaOpts);

const packages = (await listPackages()).reduce((map, dir) => {
  const manifest = getPackageManifest(dir);
  const versionMatch = manifest.version.match(versionRe);
  if (versionMatch) {
    const { name } = manifest;
    const version = `^${versionMatch[0]}`;
    map[name] = version;
  }
  return map;
}, {});

const examples = (await glob('./examples/*/')).filter(
  x => !/node_modules$/.test(x)
);
for (const example of examples) {
  let hadMatch = false;

  const manifest = getPackageManifest(example);

  if (manifest.dependencies) {
    for (const name in manifest.dependencies) {
      hadMatch = hadMatch || !!packages[name];
      if (packages[name] && packages[name] !== manifest.dependencies)
        manifest.dependencies[name] = packages[name];
    }
  }

  if (manifest.devDependencies) {
    for (const name in manifest.devDependencies) {
      hadMatch = hadMatch || !!packages[name];
      if (packages[name] && packages[name] !== manifest.devDependencies)
        manifest.devDependencies[name] = packages[name];
    }
  }

  if (
    hadMatch &&
    !(manifest.devDependencies || {})['@urql/core'] &&
    !(manifest.dependencies || {})['@urql/core']
  ) {
    (manifest.dependencies || manifest.devDependencies || {})['@urql/core'] =
      packages['@urql/core'];
  }

  await updatePackageManifest(example, manifest);
}

await updateJsr();
