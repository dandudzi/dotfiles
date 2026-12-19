#!/bin/sh

set -eu

repo_root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
script="$repo_root/tmux/scripts/codex-next-waiting.sh"
test_dir=$(mktemp -d)
trap 'rm -rf "$test_dir"' EXIT

mkdir "$test_dir/bin"

export TEST_FZF_ARGS="$test_dir/fzf-args"
export TEST_FZF_INPUT="$test_dir/fzf-input"
export TEST_LOG="$test_dir/log"
export AGENT_ATTENTION_LOCK_PATH="$test_dir/attention.lock"
export PATH="$test_dir/bin:$PATH"
export TMUX=

: > "$TEST_FZF_ARGS"
: > "$TEST_FZF_INPUT"
: > "$TEST_LOG"

printf '%s\n' '#!/bin/sh' 'case "$1" in' '  list-panes) printf "%s\\t%s\\t%s\\t%s\\t%s\\n" "zsh" "shell" "main:1.1" "%1" "" "codex" "main project" "main:2.1" "%2" "" "codex-resume" "⠋ remote project" "remote:3.2" "%3" "" "opencode" "open project" "open:4.0" "%4" "1" "opencode" "blocked project" "open:4.1" "%5" "0" ;;' '  display-message) [ "$4" = "%4" ] && [ "$5" = "#{pane_current_command}" ] && printf "%s\\n" "opencode" ;;' '  switch-client) printf "tmux:%s:%s:%s\\n" "$1" "$3" "$5" >> "$TEST_LOG" ;;' '  set-option|show-options) : ;;' 'esac' > "$test_dir/bin/tmux"
printf '%s\n' '#!/bin/sh' 'printf "%s\\n" "$@" > "$TEST_FZF_ARGS"' 'sed -n "1,4p" > "$TEST_FZF_INPUT"' 'printf "%s\\t%s\\n" "open:4.0" "%4"' > "$test_dir/bin/fzf"
chmod +x "$test_dir/bin/tmux" "$test_dir/bin/fzf"

sh "$script" --choose-active sketchybar

expected_choices="$(printf '%s\t%s\n' 'main:2.1' '%2'; printf '%s\t%s\n' '⠋ remote:3.2' '%3'; printf '%s\t%s\n' '◌ open:4.0' '%4'; printf '%s\t%s\n' 'open:4.1' '%5')"
expected_focus='tmux:switch-client:sketchybar:%4'

if [ "$(sed -n '1,4p' "$TEST_FZF_INPUT")" != "$expected_choices" ]; then
  printf '%s\n' 'expected fzf to list Codex and OpenCode panes with working markers' >&2
  exit 1
fi

if ! rg -qx 'left-click:accept' "$TEST_FZF_ARGS"; then
  printf '%s\n' 'expected fzf to accept a left-clicked active Codex pane' >&2
  exit 1
fi

if [ "$(sed -n '1p' "$TEST_LOG")" != "$expected_focus" ] || [ -n "$(sed -n '2p' "$TEST_LOG")" ]; then
  printf '%s\n' 'expected the selected pane to use switch-client for the external client' >&2
  exit 1
fi

if ! rg -q 'bind-key -n C-S-s .*--choose-active' "$repo_root/tmux/tmux.conf"; then
  printf '%s\n' 'expected Ctrl+Shift+S to open the active Codex picker' >&2
  exit 1
fi

if ! rg -qx 'map ctrl\+shift\+s' "$repo_root/kitty/kitty.conf"; then
  printf '%s\n' 'expected Kitty to pass Ctrl+Shift+S through to tmux' >&2
  exit 1
fi
