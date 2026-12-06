// Runs at the end of prepack (so for `npm pack` and `npm publish`, after the build): refuse
// a package that would work worse than a checkout. Checks that the build is there, that the
// macOS helper is a universal binary (Apple silicon and Intel) without a home folder path in
// it, and that the versions agree. When publishing, the version must also be a release one.
// (npm runs prepublishOnly before prepack, so a check there would see no build yet.)

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

const publishing = process.env.npm_command === 'publish';
if (publishing && /-dev\b/.test(pkg.version)) problems.push(`version ${pkg.version} is a development version`);
// `agent-fuse --version` and reports read src/version.ts; it must match package.json.
const src = fs.readFileSync(path.join(root, 'src', 'version.ts'), 'utf8').match(/VERSION = ["']([^"']+)["']/)?.[1];
if (src !== pkg.version) problems.push(`src/version.ts says ${src ?? '(nothing)'}, package.json says ${pkg.version}`);
for (const f of ['dist/cli.js', 'dist/index.js', 'dist/index.d.ts']) {
  if (!fs.existsSync(path.join(root, f))) problems.push(`${f} is missing (run npm run build)`);
}

const probe = path.join(root, 'native', 'darwin', '.build', 'fuse-probe');
if (!fs.existsSync(probe)) {
  problems.push('native/darwin/.build/fuse-probe is missing (publish from macOS: npm run build:probe)');
} else {
  try {
    fs.accessSync(probe, fs.constants.X_OK);
  } catch {
    problems.push('fuse-probe is not executable');
  }
  try {
    const archs = execFileSync('lipo', ['-archs', probe], { encoding: 'utf8' }).trim().split(/\s+/);
    for (const a of ['arm64', 'x86_64']) if (!archs.includes(a)) problems.push(`fuse-probe has no ${a} slice (has: ${archs.join(', ')})`);
  } catch {
    problems.push('could not read fuse-probe architectures (lipo failed)');
  }
  // The binary must not carry a path of the machine it was built on.
  const text = fs.readFileSync(probe).toString('latin1');
  const home = text.match(/\/(Users|home)\/[A-Za-z0-9._-]+/);
  if (home) problems.push(`fuse-probe contains a home folder path (${home[0]}); rebuild with native/darwin/build.sh`);
}

if (problems.length) {
  console.error(`Not ${publishing ? 'publishing' : 'packing'} agent-fuse ${pkg.version}:\n${problems.map(p => `  - ${p}`).join('\n')}`);
  process.exit(1);
}
console.log(`agent-fuse ${pkg.version}: package checks passed.`);
