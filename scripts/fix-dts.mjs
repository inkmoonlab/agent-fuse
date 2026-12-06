// Declaration files keep the `.ts` import paths of the sources. Recent TypeScript resolves
// them, older versions do not: point them at the `.js` files the build emits instead.
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
if (!dir) throw new Error('usage: node scripts/fix-dts.mjs <dist dir>');
let n = 0;
for (const file of fs.readdirSync(dir, { recursive: true })) {
  if (!String(file).endsWith('.d.ts')) continue;
  const p = path.join(dir, String(file));
  const text = fs.readFileSync(p, 'utf8');
  const out = text.replace(/(from\s+|import\(\s*)(['"])(\.{1,2}\/[^'"]+)\.ts\2/g, '$1$2$3.js$2');
  if (out !== text) {
    fs.writeFileSync(p, out);
    n++;
  }
}
console.log(`fix-dts: ${n} declaration file(s) updated in ${dir}`);
