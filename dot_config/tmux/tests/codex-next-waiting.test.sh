#!/bin/sh

set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")/../scripts" && pwd)
test_dir=$(mktemp -d)
trap 'rm -rf "$test_dir"' EXIT

mkdir "$test_dir/bin"

export TEST_LOG="$test_dir/log"
export PATH="$test_dir/bin:$PATH"
export TMUX=
export AGENT_ATTENTION_LOCK_PATH="$test_dir/attention.lock"
export AGENT_ATTENTION_RUNTIME_DIR="$test_dir/runtime"

printf '%s\n' '#!/bin/sh' 'case "$1" in' '  list-panes) exit 0 ;;' '  display-message) printf "%s\\n" "$2" >> "$TEST_LOG" ;;' 'esac' > "$test_dir/bin/tmux"
printf '%s\n' '#!/bin/sh' 'candidate="$(sed -n "1p")"' 'printf "gum input:%s\\n" "$candidate" >> "$TEST_LOG"' > "$test_dir/bin/gum"
chmod +x "$test_dir/bin/tmux" "$test_dir/bin/gum"

sh "$script_dir/codex-next-waiting.sh" --choose

if [ "$(sed -n '1p' "$TEST_LOG")" != 'gum input:No agent pane needs attention' ] || [ "$(sed -n '2p' "$TEST_LOG")" != 'No agent pane needs attention' ] || [ -n "$(sed -n '3p' "$TEST_LOG")" ]; then
  printf '%s\n' 'expected an inert agent-neutral Gum empty-state entry and status message' >&2
  exit 1
fi

# An empty queue must not produce a tmux run-shell error overlay. External
# callers still need the failure result to avoid activating another app.
: > "$TEST_LOG"
sh "$script_dir/codex-next-waiting.sh" --focus-next test-client --allow-empty
[ "$(cat "$TEST_LOG")" = 'No agent pane needs attention' ]

: > "$TEST_LOG"
if sh "$script_dir/codex-next-waiting.sh" --focus-next test-client; then
  printf '%s\n' 'expected nonzero result for an external caller without a target' >&2
  exit 1
fi
[ "$(cat "$TEST_LOG")" = 'No agent pane needs attention' ]
