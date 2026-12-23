#!/usr/bin/env bash
set +x
set -euo pipefail
name='' base='' model='' priority=50
billable=no replace=no
usage() { echo 'duck onboard [--name NAME] [--base URL] [--model ID] [--priority N] [--billable] [--replace]'; }
while (($#)); do
  case $1 in
    --name) name=${2:?}; shift 2 ;;
    --base) base=${2:?}; shift 2 ;;
    --model) model=${2:?}; shift 2 ;;
    --priority) priority=${2:?}; shift 2 ;;
    --billable) billable=yes; shift ;;
    --replace) replace=yes; shift ;;
    -h|--help) usage; exit ;;
    *) usage >&2; exit 2 ;;
  esac
done
[[ -n $name ]] || read -r -p 'Lane name: ' name
[[ -n $base ]] || read -r -p 'Provider API base URL (include /v1 if required): ' base
[[ -n $model ]] || read -r -p 'Provider model ID: ' model
args=(--name "$name" --base "$base" --model "$model" --priority "$priority" --key-stdin)
if [[ $replace == yes ]]; then args+=(--replace); fi
if [[ $billable == yes ]]; then args+=(--billable); fi
printf 'Use only a key you generated yourself. A 1-token test goes to %s and may cost money.\n' "$base" >&2
if [[ $billable == no ]]; then echo 'If metered, cancel and rerun with --billable.' >&2; fi
unset key
IFS= read -r -s -p 'API key (hidden, empty cancels): ' key
printf '\n' >&2
[[ -n $key ]] || { echo 'Cancelled.' >&2; exit 1; }
printf '%s\n' "$key" | node "${HOME:?}/.free-duckduck/add.mjs" "${args[@]}"
