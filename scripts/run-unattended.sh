#!/usr/bin/env bash
# Usage: MODEL=provider/model bash scripts/run-unattended.sh
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
. scripts/env.sh
: "${MODEL:?set MODEL=provider/model}"
mkdir -p logs
touch docs/PROGRESS.md

run() {  # $1 = marker, $2 = command file, $3 = argument
  for attempt in 1 2 3; do
    grep -qx "$1" docs/PROGRESS.md && return 0
    prompt="$(sed '1{/^---$/!q};1,/^---$/{/^---$/!d};/^---$/d' "$2")"
    timeout 6h opencode run --auto --agent unattended --model "$MODEL" \
      "${prompt//\$ARGUMENTS/$3}" </dev/null 2>&1 | tee -a "logs/${2##*/}-$3-$attempt.log"
    if ! { npm run verify && npm run build; }; then
      sed -i.bak "/^$1\$/d" docs/PROGRESS.md
    fi
  done
  grep -qx "$1" docs/PROGRESS.md
}

for n in 0 1 2 3 4 5; do
  run "PHASE $n: COMPLETE" .opencode/commands/phase.md "$n" ||
    echo "Phase $n incomplete" | tee -a logs/summary.log
done
run "ACCEPTANCE: COMPLETE" .opencode/commands/acceptance.md all
