#!/usr/bin/env bash
set -euo pipefail
umask 077
BUNDLE=$(cd "$(dirname "$0")" && pwd -P)
SKILL_DIR=$(dirname "$BUNDLE")
ROOT=${HOME:?}/.free-duckduck
usage() { echo 'Usage: bash bundle/setup.sh --harnesses claude,codex,omp,pi,other [--no-start]'; }
die() { echo "$*" >&2; exit 1; }
csv=''
start=yes
while (($#)); do
  case $1 in
    --harnesses) csv=${2:?expected comma-separated harnesses}; shift 2 ;;
    --no-start) start=no; shift ;;
    -h|--help) usage; exit ;;
    *) usage >&2; exit 2 ;;
  esac
done
[[ $csv =~ ^(claude|codex|omp|pi|other)(,(claude|codex|omp|pi|other))*$ ]] || { usage >&2; exit 2; }
node -e 'process.exit(typeof require("node:util").parseArgs === "function" && parseInt(process.versions.node) >= 18 ? 0 : 1)' || die 'Install Node.js 18.3 or newer.'
command -v curl >/dev/null || die 'Install curl first.'
files=(server.mjs wire.mjs probe.mjs add.mjs duck agent.sh onboard.sh)
for file in "${files[@]}" lanes.template.json; do
  [[ -f $BUNDLE/$file ]] || die "Incomplete bundle: missing $file"
done
for file in "$ROOT" "$ROOT/keys" "$ROOT/lanes.json" "$ROOT/.bundle-v1" "$ROOT/fd.log" "$ROOT/fd.pid" "$ROOT/state.json" "$ROOT/quota.json"; do
  [[ ! -L $file ]] || die "Refusing symlink: $file"
done
for file in "${files[@]}"; do
  dest=$ROOT/$file
  [[ ! -L $dest && ( ! -e $dest || ( -f $dest && -f $ROOT/.bundle-v1 ) ) ]] || die "Not replacing unmanaged $dest; back up and move the old runtime first."
done
mkdir -p "$ROOT/keys" "$HOME/.local/bin"
chmod 700 "$ROOT" "$ROOT/keys"
: >>"$ROOT/.bundle-v1"
for file in "${files[@]}"; do
  tmp=$(mktemp "$ROOT/.install.XXXXXXXX")
  cp "$BUNDLE/$file" "$tmp"
  chmod 700 "$tmp"
  mv -f "$tmp" "$ROOT/$file"
done
if [[ ! -e $ROOT/lanes.json ]]; then
  (set -C; cat "$BUNDLE/lanes.template.json" >"$ROOT/lanes.json")
fi
node "$ROOT/wire.mjs" --harnesses "$csv" --skill-dir "$SKILL_DIR"
cli=$HOME/.local/bin/duck
if [[ ! -e $cli && ! -L $cli ]]; then
  ln -s "$ROOT/duck" "$cli"
elif [[ ! $cli -ef $ROOT/duck ]]; then
  echo "Keeping existing $cli unchanged." >&2
  cli=$ROOT/duck
fi
if [[ $start == yes ]]; then "$ROOT/duck" up; fi
printf 'CLI: %s\nTo connect your own provider: "%s" onboard\n' "$cli" "$cli"
case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) printf 'PATH: ~/.local/bin is not on your PATH in this shell. Use the CLI path above, or run: export PATH="$HOME/.local/bin:$PATH"\n' ;;
esac
