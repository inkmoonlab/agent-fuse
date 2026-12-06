#!/bin/sh
# Build the macOS helper. Output: native/darwin/.build/fuse-probe (universal when both
# architectures build, otherwise the host architecture). The npm package ships this file;
# scripts/check-package.mjs refuses to publish one that is not universal.
set -eu
if [ "$(uname -s)" != "Darwin" ]; then
  echo "fuse-probe is macOS only; skipped on $(uname -s)."
  exit 0
fi
here=$(cd "$(dirname "$0")" && pwd)
out="$here/.build"
mkdir -p "$out"
min=13.0

# Build from inside the folder with a relative source path, so the binary carries no
# absolute path of the machine that built it.
cd "$here"
swiftc -O -target "arm64-apple-macos$min" -o ".build/fuse-probe-arm64" "fuse-probe.swift"
# Write a new file and rename it into place: a running daemon keeps using the old one.
if swiftc -O -target "x86_64-apple-macos$min" -o ".build/fuse-probe-x86_64" "fuse-probe.swift" 2>/dev/null; then
  lipo -create -output ".build/fuse-probe.new" ".build/fuse-probe-arm64" ".build/fuse-probe-x86_64"
else
  cp ".build/fuse-probe-arm64" ".build/fuse-probe.new"
fi
chmod 755 ".build/fuse-probe.new"
mv -f ".build/fuse-probe.new" ".build/fuse-probe"
echo "built $out/fuse-probe ($(lipo -archs .build/fuse-probe))"
