#!/bin/sh
set -eu

repo_root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
script="$repo_root/tmux/scripts/codex-next-waiting.sh"
test_dir=$(mktemp -d)
trap 'rm -rf "$test_dir"' EXIT
mkdir "$test_dir/bin" "$test_dir/state"
export TEST_TMUX_STATE="$test_dir/state"
export TEST_FZF_ARGS="$test_dir/fzf-args"
export TEST_FZF_INPUT="$test_dir/fzf-input"
export TEST_LOG="$test_dir/log"
export TEST_HELPER="$script"
export TEST_REFRESH="$test_dir/refresh.json"
export TEST_REFRESH_OUTPUT="$test_dir/refresh-output"
export AGENT_ATTENTION_LOCK_PATH="$test_dir/attention.lock"
export AGENT_ATTENTION_RUNTIME_DIR="$test_dir/runtime"
export AGENT_ATTENTION_TEST_DISABLE_PROCESS_CHECK=1
export CODEX_HOME="$test_dir/codex"
export XDG_DATA_HOME="$test_dir/data"
export PATH="$test_dir/bin:$PATH"
export TMUX=
: > "$TEST_LOG"

cat > "$test_dir/bin/tmux" <<'TMUX'
#!/bin/sh
set -eu
store=$TEST_TMUX_STATE
get() { cat "$store/$1.$2" 2>/dev/null || true; }
expand() {
  pane=$1 format=$2
  case "$pane" in
    %1) command=zsh;; %2) command=codex;; %3) command=codex-resume;; %4|%5) command=opencode;; *) command=;;
  esac
  pane_title='Unrelated terminal title'
  [ "$pane" != %3 ] || pane_title='⠋ Legacy running'
  awk -v format="$format" -v pane="$pane" -v command="$command" -v title="$pane_title" \
      -v working="$(get "$pane" @agent_working)" -v waiting="$(get "$pane" @codex_waiting)" \
      -v owner="$(get "$pane" @agent_client_id)" -v activation="$(get "$pane" @agent_activation_id)" \
      -v harness="$(get "$pane" @agent_harness)" -v alerts="$(get "$pane" @agent_alert_ids)" '
    BEGIN {
      gsub(/#\{pane_id\}/,pane,format);gsub(/#\{pane_current_command\}/,command,format)
      gsub(/#\{pane_pid\}/,substr(pane,2)+100,format);gsub(/#\{pane_tty\}/,"/dev/ttys001",format)
      gsub(/#\{pane_title\}/,title,format);gsub(/#\{pane_current_path\}/,"/fixture/directory",format)
      gsub(/#\{session_name\}/,"fixture",format);gsub(/#\{window_index\}/,"1",format);gsub(/#\{pane_index\}/,"0",format)
      gsub(/#\{client_pid\}/,"12345",format);gsub(/#\{client_created\}/,"123",format);gsub(/#\{client_name\}/,"sketchybar",format)
      gsub(/#\{client_height\}/,"40",format);gsub(/#\{client_width\}/,"140",format)
      gsub(/#\{@agent_working\}/,working,format);gsub(/#\{@codex_waiting\}/,waiting,format)
      gsub(/#\{@agent_client_id\}/,owner,format);gsub(/#\{@agent_activation_id\}/,activation,format)
      gsub(/#\{@agent_harness\}/,harness,format);gsub(/#\{@agent_alert_ids\}/,alerts,format)
      print format
    }'
}
case "$1" in
  list-panes|list-clients)
    operation=$1; shift; format='#{pane_id}'
    while [ "$#" -gt 0 ]; do case "$1" in -F) format=$2; shift 2;; *) shift;; esac; done
    if [ "$operation" = list-clients ]; then expand "$(get client selected | head -1)" "$format"; else
      for pane in %1 %2 %3 %4 %5; do expand "$pane" "$format"; done
    fi;;
  display-message)
    shift; target=; format=; client=''
    while [ "$#" -gt 0 ]; do case "$1" in -t) target=$2; shift 2;; -c) client=$2; shift 2;; -p) shift;; *) format=$1; shift;; esac; done
    if [ -z "$target" ]; then target="$(get client selected)"; fi
    expand "${target:-%1}" "$format";;
  show-options|set-option)
    operation=$1; shift; scope=global; unset_value=0
    while [ "$#" -gt 0 ]; do case "$1" in
      -t) scope=$2; shift 2;; -p*|-g*) case "$1" in *u*) unset_value=1;; esac; shift;; -q*|-v*) shift;; *) break;; esac; done
    key=${1:-}; [ -n "$key" ] || exit 0
    if [ "$operation" = show-options ]; then get "$scope" "$key"; elif [ "$unset_value" = 1 ]; then rm -f "$store/$scope.$key"; else printf '%s' "${2:-}" > "$store/$scope.$key"; fi;;
  switch-client)
    shift; client=default; target=''
    while [ "$#" -gt 0 ]; do case "$1" in -c) client=$2; shift 2;; -t) target=$2; shift 2;; *) shift;; esac; done
    printf '%s' "$target" > "$store/client.selected"
    printf 'tmux:switch-client:%s:%s\n' "$client" "$target" >> "$TEST_LOG";;
  display-popup)
    for arg do command=$arg; done
    /bin/sh -c "$command";;
  *) :;;
esac
TMUX
cat > "$test_dir/bin/fzf" <<'FZF'
#!/bin/sh
[ "${1:-}" != --filter ] || exec /opt/homebrew/bin/fzf "$@"
printf '%s\n' "$@" > "$TEST_FZF_ARGS"
cat > "$TEST_FZF_INPUT"
# Emulate the UI's change event after a real publication has updated a title.
sh "$TEST_HELPER" --publish-sessions %4 104-20260101T000000 open-test 2 < "$TEST_REFRESH" >/dev/null
reload=$(printf '%s\n' "$@" | sed -n 's/^change:reload(\(.*\))$/\1/p' | sed "s/{q}/'magnetic'/g")
[ -n "$reload" ] && /bin/sh -c "$reload" > "$TEST_REFRESH_OUTPUT"
clear=$(printf '%s\n' "$@" | sed -n 's/^change:reload(\(.*\))$/\1/p' | sed "s/{q}/''/g")
printf '\n\n'
/bin/sh -c "$clear" | awk -F '\t' '/Implement authentication/{print $1; exit}'
FZF
chmod +x "$test_dir/bin/tmux" "$test_dir/bin/fzf"

now=$(($(date +%s) * 1000))
sh "$script" --register %2 102-20260101T000000 codex-test codex >/dev/null
printf '%s\n' "{\"selected\":\"thread\",\"sessions\":[{\"id\":\"thread\",\"incarnation\":\"one\",\"title\":\"Implement authentication\",\"directory\":\"$HOME/projects/backend\",\"firstSeenMs\":$now,\"latestActivityMs\":$now,\"working\":true,\"inputs\":[]}]}" | sh "$script" --publish-sessions %2 102-20260101T000000 codex-test 1 >/dev/null
sh "$script" --register %4 104-20260101T000000 open-test opencode >/dev/null
printf '%s\n' "{\"selected\":\"a\",\"sessions\":[{\"id\":\"a\",\"incarnation\":\"a\",\"title\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa magnetic\",\"directory\":\"$HOME/long-directory/project-with-long-name\",\"firstSeenMs\":$now,\"latestActivityMs\":$now,\"working\":false,\"inputs\":[\"permission:abc\"]},{\"id\":\"b\",\"incarnation\":\"b\",\"title\":\"Second tab\",\"directory\":\"/other/path\",\"firstSeenMs\":$now,\"latestActivityMs\":$now,\"working\":false,\"inputs\":[]}]}" | sh "$script" --publish-sessions %4 104-20260101T000000 open-test 1 >/dev/null

printf '%s\n' "{\"selected\":\"a\",\"sessions\":[{\"id\":\"a\",\"incarnation\":\"a\",\"title\":\"Fresh magnetic title\",\"directory\":\"/fresh/path\",\"firstSeenMs\":$now,\"latestActivityMs\":$now,\"working\":false,\"inputs\":[\"permission:abc\"]},{\"id\":\"b\",\"incarnation\":\"b\",\"title\":\"Second tab\",\"directory\":\"/other/path\",\"firstSeenMs\":$now,\"latestActivityMs\":$now,\"working\":false,\"inputs\":[]}]}" > "$TEST_REFRESH"

sh "$script" --choose-active sketchybar
rg -q 'codex +fixture +Implement authentication +~/projects/backend' "$TEST_FZF_INPUT"
rg -q 'opencode +fixture +aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\.\.\. +\.\.\.project-with-long-name' "$TEST_FZF_INPUT"
rg -q 'opencode +fixture +Second tab +/other/path' "$TEST_FZF_INPUT"
[ "$(wc -l < "$TEST_FZF_INPUT" | tr -d ' ')" = 5 ] # two legacy agents and three structured sessions
[ "$(cat "$TEST_LOG")" = 'tmux:switch-client:sketchybar:%2' ]
rg -qx 'left-click:accept,enter:accept-non-empty' "$TEST_FZF_ARGS"
rg -q '^change:reload\(' "$TEST_FZF_ARGS"
rg -qx -- '--disabled' "$TEST_FZF_ARGS"
rg -qx -- '--accept-nth=1' "$TEST_FZF_ARGS"
rg -qx -- '--footer-border=line' "$TEST_FZF_ARGS"
for entry in "$(printf '\033[32m●\033[0m Finished')" "$(printf '\033[34m●\033[0m Working')" '? Input required' "$(printf '\033[33m●\033[0m Failed/interrupted')" "$(printf '\033[31m●\033[0m Stale (3d)')" 'Blank = idle'; do
  grep -Fq -- "$entry" "$TEST_FZF_ARGS"
done
rg -qx 'Ctrl\+F  Find in history' "$TEST_FZF_ARGS"
rg -qx -- '--expect=ctrl-f' "$TEST_FZF_ARGS"
rg -q 'Fresh magnetic title +/fresh/path' "$TEST_REFRESH_OUTPUT"
[ "$(wc -l < "$TEST_REFRESH_OUTPUT" | tr -d ' ')" = 1 ]
[ "$(sh "$script" --active-rows magnetic | wc -l | tr -d ' ')" = 1 ]
[ -z "$(sh "$script" --active-rows 'Unrelated terminal title')" ]
rg -q 'bind-key -n C-S-s .*--choose-active' "$repo_root/tmux/tmux.conf"
rg -qx 'map ctrl\+shift\+s' "$repo_root/kitty/kitty.conf"

# Selecting the current pane must clear its terminal alert without waiting for
# a navigation hook that tmux may not emit for a same-pane selection.
printf '%s\n' "{\"selected\":\"thread\",\"sessions\":[{\"id\":\"thread\",\"incarnation\":\"one\",\"title\":\"Implement authentication\",\"directory\":\"$HOME/projects/backend\",\"firstSeenMs\":$now,\"latestActivityMs\":$now,\"working\":false,\"inputs\":[],\"terminal\":{\"id\":\"done\",\"outcome\":\"completion\"}}]}" | sh "$script" --publish-sessions %2 102-20260101T000000 codex-test 2 >/dev/null
row=$(sh "$script" --active-rows 'Implement authentication')
printf '%s\n' "$row" | grep -Fq "$(printf '\033[32m')"
key=$(printf '%s\n' "$row" | cut -f1)
sh "$script" --focus-session "$key" sketchybar
row=$(sh "$script" --active-rows 'Implement authentication')
printf '%s\n' "$row" | cut -f2 | grep -q '^  codex'
[ "$(cat "$TEST_LOG")" = 'tmux:switch-client:sketchybar:%2' ]
