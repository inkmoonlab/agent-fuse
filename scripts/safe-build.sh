#!/bin/sh
# Build dist/ safely. On a machine where agent-fuse's hook is installed from this checkout,
# every agent session runs dist/cli.js on every tool call, so a broken build would break
# (or block) all of them. This compiles to a scratch folder, runs the hook against the
# corpus, and only then swaps it in. The previous dist/ is moved to .local/dist-prev/.
set -eu
cd "$(dirname "$0")/.."
stamp=$(date +%Y%m%d-%H%M%S)
cand=.local/dist-candidate
mkdir -p .local/dist-prev
if [ -e "$cand" ]; then mv "$cand" ".local/dist-prev/candidate-$stamp"; fi
# Never ship a build whose tests fail.
node_modules/.bin/tsc -p tsconfig.json --noEmit
AGENT_FUSE_NO_NOTIFY=1 node --test --test-concurrency=2 --test-timeout=120000 "test/**/*.test.ts" > .local/last-test-run.txt 2>&1 || {
  grep -E "^✖|^ℹ (tests|pass|fail)" .local/last-test-run.txt | head -20
  echo "tests failed: dist/ left unchanged (full output in .local/last-test-run.txt)"
  exit 1
}
grep -E "^ℹ (tests|pass|fail)" .local/last-test-run.txt
node_modules/.bin/tsc -p tsconfig.build.json --outDir "$cand"
node scripts/fix-dts.mjs "$cand"
node scripts/hook-smoke.mjs "$cand/cli.js"
if [ -d dist ]; then mv dist ".local/dist-prev/$stamp"; fi
mv "$cand" dist
echo "dist/ replaced; previous build kept in .local/dist-prev/$stamp"
echo "Restart the daemon so it runs the new code: agent-fuse restart"
