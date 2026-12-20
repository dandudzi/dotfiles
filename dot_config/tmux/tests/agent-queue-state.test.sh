#!/bin/sh

# Regression coverage for the public shared-agent queue interface.  The fake
# tmux server stores options on disk so separate helper processes share state.
set -eu

repo_root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
script="$repo_root/tmux/scripts/codex-next-waiting.sh"
test_dir=$(mktemp -d)
trap 'rm -rf "$test_dir"' EXIT

mkdir "$test_dir/bin" "$test_dir/state"
export TEST_TMUX_STATE="$test_dir/state"
export TEST_TMUX_TRACE="$test_dir/trace"
export TEST_TMUX_PANES="$test_dir/panes"
export TEST_TMUX_HELPER="$script"
export AGENT_ATTENTION_TEST_DISABLE_PROCESS_CHECK=1
export AGENT_ATTENTION_LOCK_PATH="$test_dir/attention.lock"
export AGENT_ATTENTION_RUNTIME_DIR="$test_dir/runtime"
export PATH="$test_dir/bin:$PATH"

cat > "$test_dir/bin/tmux" <<'TMUX'
#!/bin/sh
set -eu

state=${TEST_TMUX_STATE:?}
panes=${TEST_TMUX_PANES:?}
trace=${TEST_TMUX_TRACE:?}

key_name() { printf '%s' "$1" | tr '@:/% ' '_____'; }
option_file() { printf '%s/%s.%s\n' "$state" "$1" "$(key_name "$2")"; }
get_option() {
  file=$(option_file "$1" "$2")
  [ -f "$file" ] && cat "$file"
}
set_option() {
  file=$(option_file "$1" "$2")
  if [ "${3:-}" = '__UNSET__' ]; then
    rm -f "$file"
    return
  fi
  tmp="$file.$$.tmp"
  printf '%s' "$3" > "$tmp"
  mv "$tmp" "$file"
}
pane_record() { awk -F '|' -v pane="$1" '$1 == pane { print; exit }' "$panes"; }
pane_field() { pane_record "$1" | awk -F '|' -v field="$2" '{ print $field }'; }
expand_format() {
  pane=$1
  format=$2
  command=$(pane_field "$pane" 2)
  session=$(pane_field "$pane" 3)
  window=$(pane_field "$pane" 4)
  pane_index=$(pane_field "$pane" 5)
  tty=$(pane_field "$pane" 6)
  waiting=$(get_option "pane_$pane" @codex_waiting || true)
  alerts=$(get_option "pane_$pane" @agent_alert_ids || true)
  ack=$(get_option "pane_$pane" @agent_acknowledged_ids || true)
  working=$(get_option "pane_$pane" @agent_working || true)
  owner=$(get_option "pane_$pane" @agent_client_id || true)
  activation=$(get_option "pane_$pane" @agent_activation_id || true)
  harness=$(get_option "pane_$pane" @agent_harness || true)
  awk -v value="$format" -v pane="$pane" -v command="$command" -v session="$session" \
    -v window="$window" -v pane_index="$pane_index" -v tty="$tty" -v waiting="$waiting" \
    -v alerts="$alerts" -v ack="$ack" -v working="$working" -v owner="$owner" -v activation="$activation" -v harness="$harness" '
      BEGIN {
        gsub(/#\{pane_id\}/, pane, value); gsub(/#\{pane_current_command\}/, command, value)
        gsub(/#\{session_name\}/, session, value); gsub(/#\{window_index\}/, window, value)
        gsub(/#\{pane_index\}/, pane_index, value); gsub(/#\{pane_tty\}/, tty, value)
        gsub(/#\{@codex_waiting\}/, waiting, value); gsub(/#\{@agent_alert_ids\}/, alerts, value)
        gsub(/#\{@agent_acknowledged_ids\}/, ack, value); gsub(/#\{@agent_working\}/, working, value)
        gsub(/#\{@agent_client_id\}/, owner, value); gsub(/#\{@agent_activation_id\}/, activation, value)
        gsub(/#\{@agent_harness\}/, harness, value)
        print value
      }'
}
maybe_barrier() {
  [ "${TEST_TMUX_BLOCK_COMMAND:-}" = "$1" ] || return 0
  [ -n "${TEST_TMUX_BARRIER:-}" ] || return 0
  once="$TEST_TMUX_BARRIER.once"
  [ -e "$once" ] && return 0
  : > "$once"
  printf 'entered:%s\n' "$1" >> "$trace"
  : > "$TEST_TMUX_BARRIER.entered"
  IFS= read -r _ < "$TEST_TMUX_BARRIER"
  printf 'released:%s\n' "$1" >> "$trace"
}

command=${1:-}
shift || true
printf '%s\n' "$command $*" >> "$trace"
case "$command" in
  list-panes)
    format='#{pane_id}'
    filter=''
    while [ "$#" -gt 0 ]; do
      case "$1" in
        -F) format=$2; shift 2 ;;
        -f) filter=$2; shift 2 ;;
        -t) target=$2; shift 2 ;;
        *) shift ;;
      esac
    done
    while IFS='|' read -r pane _command _session _window _index _tty; do
      [ -n "$pane" ] || continue
      if [ -n "$filter" ] && printf '%s' "$filter" | grep -q '@codex_waiting'; then
        [ "$(get_option "pane_$pane" @codex_waiting || true)" = 1 ] || continue
      fi
      expand_format "$pane" "$format"
    done < "$panes"
    ;;
  display-message)
    target=''; format=''; client=''
    while [ "$#" -gt 0 ]; do
      case "$1" in
        -t) target=$2; shift 2 ;;
        -c) client=$2; shift 2 ;;
        -p) shift ;;
        *) format=$1; shift ;;
      esac
    done
    if [ "${TEST_TMUX_STRUCTURED:-0}" = 1 ] && [ "$client" = proof ]; then
      if [ "$format" = '#{client_pid}-#{client_created}' ]; then printf '%s\n' '123-456'; exit; fi
      target=$(get_option client_proof selected || true)
    fi
    [ -n "$target" ] || target=%1
    expand_format "$target" "$format"
    ;;
  list-clients)
    [ "${TEST_TMUX_STRUCTURED:-0}" = 1 ] || exit 0
    format=${2:-'#{pane_id}'}
    target=$(get_option client_proof selected || true)
    [ -n "$target" ] || target=%2
    printf '%s\n' "$format" | sed -e 's/#{client_pid}/123/g' -e 's/#{client_created}/456/g' -e "s/#{pane_id}/$target/g" -e 's/#{client_name}/proof/g'
    ;;
  show-options)
    scope=global
    target=''
    key=''
    while [ "$#" -gt 0 ]; do
      case "$1" in
        -p*) scope=pane; shift ;;
        -g*) scope=global; shift ;;
        -t) target=$2; shift 2 ;;
        -q|-v|-qv|-vq) shift ;;
        *) key=$1; shift ;;
      esac
    done
    [ "$scope" = global ] || scope="pane_$target"
    value=$(get_option "$scope" "$key" || true)
    [ -n "$value" ] || exit 1
    printf '%s\n' "$value"
    ;;
  set-option)
    maybe_barrier set-option
    scope=global
    target=''
    unset_value=0
    while [ "$#" -gt 0 ]; do
      case "$1" in
        -p*) scope=pane; shift ;;
        -g*) scope=global; shift ;;
        -t) target=$2; shift 2 ;;
        -*u*) unset_value=1; shift ;;
        -q|-q*) shift ;;
        *) break ;;
      esac
    done
    key=${1:-}; value=${2:-}
    [ "$scope" = global ] || scope="pane_$target"
    if [ "$unset_value" = 1 ]; then set_option "$scope" "$key" __UNSET__; else set_option "$scope" "$key" "$value"; fi
    ;;
  switch-client)
    maybe_barrier switch-client
    client=default
    target=''
    while [ "$#" -gt 0 ]; do
      case "$1" in -c) client=$2; shift 2 ;; -t) target=$2; shift 2 ;; *) shift ;; esac
    done
    [ "${TEST_TMUX_SWITCH_FAIL:-0}" = 1 ] && exit 1
    set_option "client_$client" selected "$target"
    if [ "${TEST_TMUX_STRUCTURED:-0}" = 1 ] && [ "$client" = proof ]; then
      sh "$TEST_TMUX_HELPER" --observe-focus 123-456 "$target" "$(get_option global @agent_navigation_123-456 || true)" "$(get_option "pane_$target" @agent_alert_ids || true)" "$(get_option "pane_$target" @codex_alert_generation || true)" "$(get_option "pane_$target" @agent_active_alert_ids || true)"
    fi
    ;;
  show-environment) printf '%s\n' "TMUX=/tmp/agent-queue-test,1,0" ;;
  refresh-client|set-hook|display-panes) : ;;
  *) : ;;
esac
TMUX
chmod +x "$test_dir/bin/tmux"

cat > "$TEST_TMUX_PANES" <<'PANES'
%1|opencode|one|1|0|/dev/ttys001
%2|codex|two|2|0|/dev/ttys002
%3|zsh|three|3|0|/dev/ttys003
%4|opencode|four|4|0|/dev/ttys004
%5|opencode|five|5|0|/dev/ttys005
PANES
: > "$TEST_TMUX_TRACE"

fail() { printf '%s\n' "FAIL: $*" >&2; exit 1; }
assert_eq() { [ "$2" = "$3" ] || fail "$1: expected [$2], got [$3]"; }
assert_waiting() { assert_eq "waiting $1" "$2" "$(tmux show-options -p -t "$1" -qv @codex_waiting 2>/dev/null || true)"; }
assert_count() { assert_eq 'queue count' "$1" "$(sh "$script" --count)"; }
option() { tmux show-options -p -t "$1" -qv "$2" 2>/dev/null || true; }
wait_for_file() {
  file=$1
  count=0
  while [ ! -e "$file" ]; do
    count=$((count + 1))
    [ "$count" -lt 500 ] || fail "timed out waiting for $file"
    sleep 0.01
  done
}
register() { sh "$script" --register "$1" "$2" "$3"; }
publish() { sh "$script" --publish "$1" "$2" "$3" "$4" "$5"; }
observe() { sh "$script" --observe-focus "$1" "$2" "$3" "$4" "$5"; }
focus() { sh "$script" --focus-next "$1"; }

# 2--4: supported panes enter once; non-agent panes never enter the queue.
register %1 101-20260101T000000 activation-one >/dev/null
register %5 105-20260101T000000 activation-five >/dev/null
publish %1 101-20260101T000000 activation-one 0 alert-one >/dev/null
sh "$script" --mark-pane %2
sh "$script" --mark-pane %3
publish %1 101-20260101T000000 activation-one 0 alert-one >/dev/null
assert_waiting %1 1
assert_waiting %2 1
assert_waiting %3 ''
assert_count 2

# 5 and 7: explicit focus uses its snapshot; a later alert remains waiting.
focus client-focus
assert_waiting %1 ''
publish %1 101-20260101T000000 activation-one 0 alert-two >/dev/null
assert_waiting %1 1
assert_eq 'retired acknowledgement is pruned from later OpenCode state' '' "$(option %1 @agent_acknowledged_ids)"

# 6: disposal and reconciliation remove exited owners from the shared count.
sh "$script" --dispose %1 101-20260101T000000 activation-one
assert_waiting %1 ''
assert_count 1

# 8: a Codex bell is acknowledged without OpenCode alert identities.
sh "$script" --mark-pane %2
observe client-focus %2 '' "$(option %2 @agent_alert_ids)" "$(option %2 @codex_alert_generation)"
assert_waiting %2 ''

# 9 and 14: a hook snapshot never acknowledges an alert published after it.
publish %4 104-20260101T000000 activation-four 0 first >/dev/null 2>&1 || true
register %4 104-20260101T000000 activation-four >/dev/null
publish %4 104-20260101T000000 activation-four 0 first >/dev/null
observe client-four %4 '' first ''
publish %4 104-20260101T000000 activation-four 0 first,second >/dev/null
assert_waiting %4 1
assert_eq 'manual snapshot acknowledgement' first "$(option %4 @agent_acknowledged_ids)"

# 10: keep a real lock held at a deterministic tmux command.  A concurrent
# publisher cannot enter until the first transaction is released.
barrier="$test_dir/publish-barrier"
mkfifo "$barrier"
export TEST_TMUX_BARRIER="$barrier"
export TEST_TMUX_BLOCK_COMMAND=set-option
( publish %4 104-20260101T000000 activation-four 0 first,second,third ) & holder=$!
wait_for_file "$barrier.entered"
if /usr/bin/lockf -k -s -t 0 "$AGENT_ATTENTION_LOCK_PATH" true 2>/dev/null; then fail 'transaction lock was not held'; fi
( publish %5 105-20260101T000000 activation-five 0 five-one ) & contender=$!
if [ "$(grep -c 'entered:set-option' "$TEST_TMUX_TRACE")" -ne 1 ]; then fail 'second transaction entered early'; fi
printf 'release\n' > "$barrier"
wait "$holder"
wait "$contender"
unset TEST_TMUX_BARRIER TEST_TMUX_BLOCK_COMMAND
assert_count 2
assert_waiting %4 1
assert_waiting %5 1

# 11: updates to two panes serialize and retain both waiting panes.
publish %1 101-20260101T000000 activation-one 0 should-be-ignored >/dev/null 2>&1 || true
( publish %4 104-20260101T000000 activation-four 0 four-a,four-b ) & first=$!
( publish %5 105-20260101T000000 activation-five 0 five-one,five-two ) & second=$!
wait "$first"; wait "$second"
assert_count 2

# 12 and 15: duplicate hooks are inert, while A -> B -> A visits each use the
# immutable snapshot recorded at dispatch.
publish %4 104-20260101T000000 activation-four 0 a >/dev/null
observe nav %4 '' a ''
observe nav %4 '' a ''
assert_eq 'duplicate hook acknowledgement' a "$(option %4 @agent_acknowledged_ids)"
publish %4 104-20260101T000000 activation-four 0 a,a2 >/dev/null
publish %5 105-20260101T000000 activation-five 0 b >/dev/null
observe nav %4 '' a,a2 ''
observe nav %5 '' b ''
observe nav %4 '' a,a2 ''
assert_waiting %4 ''
assert_waiting %5 ''

# 13: failure to switch clients must leave its captured alerts waiting.
publish %4 104-20260101T000000 activation-four 0 failed-focus >/dev/null
TEST_TMUX_SWITCH_FAIL=1 sh "$script" --focus-next failing-client || true
assert_waiting %4 1

# 16: later Codex bells survive their selection capture.
sh "$script" --mark-pane %2
observe codex-client %2 '' "$(option %2 @agent_alert_ids)" "$(option %2 @codex_alert_generation)"
sh "$script" --mark-pane %2
assert_waiting %2 1
focus prelude-client

# 17--18: manual visits during an explicit X reservation acknowledge Y and
# the returned X snapshot independently.  The original focus cannot erase Y.
publish %4 104-20260101T000000 activation-four 0 x-old >/dev/null
publish %5 105-20260101T000000 activation-five 0 y-old >/dev/null
nav_barrier="$test_dir/nav-barrier"
mkfifo "$nav_barrier"
export TEST_TMUX_BARRIER="$nav_barrier"
export TEST_TMUX_BLOCK_COMMAND=switch-client
( focus reserved-client ) & reservation=$!
wait_for_file "$nav_barrier.entered"
observe reserved-client %5 '' y-old ''
publish %4 104-20260101T000000 activation-four 0 x-old,x-new >/dev/null
observe reserved-client %4 '' x-old,x-new ''
printf 'release\n' > "$nav_barrier"
wait "$reservation"
unset TEST_TMUX_BARRIER TEST_TMUX_BLOCK_COMMAND
assert_waiting %5 ''
assert_waiting %4 ''
assert_eq 'returned X acknowledgement has both visits' 'x-old,x-new' "$(option %4 @agent_acknowledged_ids)"

# 19--20: a synchronous observer has a bounded real lock wait.  Its recorded
# visit makes the later duplicate inert, so the newer alert stays waiting.
timeout_barrier="$test_dir/timeout-barrier"
mkfifo "$timeout_barrier"
export TEST_TMUX_BARRIER="$timeout_barrier"
export TEST_TMUX_BLOCK_COMMAND=set-option
( publish %4 104-20260101T000000 activation-four 0 timeout-old ) & timeout_holder=$!
wait_for_file "$timeout_barrier.entered"
start=$(date +%s)
observe timed-client %4 '' timeout-old '' >/dev/null 2>&1
elapsed=$(( $(date +%s) - start ))
[ "$elapsed" -le 2 ] || fail "observer lock wait exceeded bound: ${elapsed}s"
kill -0 "$timeout_holder" 2>/dev/null || fail 'lock holder exited before release'
printf 'release\n' > "$timeout_barrier"
wait "$timeout_holder"
unset TEST_TMUX_BARRIER TEST_TMUX_BLOCK_COMMAND
publish %4 104-20260101T000000 activation-four 0 timeout-old,timeout-new >/dev/null
observe timed-client %4 '' timeout-old ''
assert_waiting %4 1
assert_eq 'timed-out duplicate did not acknowledge later alert' '' "$(option %4 @agent_acknowledged_ids)"

# Structured harnesses keep per-session alerts. A confirmed exact focus only
# acknowledges its captured terminal identity; another tab still keeps the pane waiting.
structured_register=$(sh "$script" --register %1 101-20260101T000000 structured-activation opencode)
printf '%s' "$structured_register" | grep -q '"harness":"opencode"' || fail 'structured register returns persisted JSON state'
printf '%s' '{"selected":"tab-a","sessions":[{"id":"tab-a","incarnation":"one","title":"A","directory":"/tmp/a","firstSeenMs":10,"latestActivityMs":20,"working":false,"inputs":[],"terminal":{"id":"done-a","outcome":"completion"}},{"id":"tab-b","incarnation":"two","title":"B","directory":"/tmp/b","firstSeenMs":11,"latestActivityMs":21,"working":false,"inputs":[],"terminal":{"id":"done-b","outcome":"failure"}}]}' | sh "$script" --publish-sessions %1 101-20260101T000000 structured-activation 1 >/dev/null
assert_waiting %1 1
snapshot=$(sh "$script" --active-snapshot)
printf '%s' "$snapshot" | grep -q '"title":"A"' || fail 'active snapshot exposes structured sessions'
export TEST_TMUX_STRUCTURED=1
key=$(printf '%s' "$snapshot" | bun -e 'const rows=JSON.parse(await new Response(Bun.stdin.stream()).text());console.log(rows.find(x=>x.title==="A").key)')
tmux switch-client -c proof -t %2
sh "$script" --focus-session "$key" proof
claim=$(sh "$script" --claim-focus-request %1 101-20260101T000000 structured-activation)
printf '%s' "$claim" | grep -q '"kind":"focus"' || fail 'selected tab creates focus request'
op=$(printf '%s' "$claim" | sed -n 's/.*"operationId":"\([^"]*\)".*/\1/p')
sh "$script" --confirm-session-focus %1 101-20260101T000000 structured-activation "$op" tab-a one >/dev/null
snapshot=$(sh "$script" --active-snapshot)
printf '%s' "$snapshot" | grep -q '"acknowledged":\["done-a"\]' || fail 'confirmed focus acknowledges only selected tab alert'
assert_waiting %1 1

# A stale complete publication is rejected without restoring an acknowledged alert.
printf '%s' '{"selected":"tab-a","sessions":[{"id":"tab-a","incarnation":"one","title":"old","directory":"/tmp/a","firstSeenMs":1,"latestActivityMs":1,"working":false,"inputs":[],"terminal":{"id":"old","outcome":"completion"}}]}' | sh "$script" --publish-sessions %1 101-20260101T000000 structured-activation 1 >/dev/null 2>&1 || true
snapshot=$(sh "$script" --active-snapshot)
printf '%s' "$snapshot" | grep -q '"done-b"' || fail 'stale publication leaves valid structured snapshot unchanged'

# Manual pane visits must not acknowledge the previously published active tab.
# A subsequent alert remains outside the immutable observation snapshot.
tmux switch-client -c proof -t %2
tmux switch-client -c proof -t %1
claim=$(sh "$script" --claim-focus-request %1 101-20260101T000000 structured-activation)
printf '%s' "$claim" | grep -q '"kind":"observe"' || fail 'manual pane visit enqueues observation without focus'
op=$(printf '%s' "$claim" | sed -n 's/.*"operationId":"\([^"]*\)".*/\1/p')
printf '%s' '{"selected":"tab-a","sessions":[{"id":"tab-a","incarnation":"one","title":"A","directory":"/tmp/a","firstSeenMs":10,"latestActivityMs":20,"working":false,"inputs":[],"terminal":{"id":"done-a","outcome":"completion"}},{"id":"tab-b","incarnation":"two","title":"B","directory":"/tmp/b","firstSeenMs":11,"latestActivityMs":22,"working":false,"inputs":["permission:new"],"terminal":{"id":"done-b","outcome":"failure"}}]}' | sh "$script" --publish-sessions %1 101-20260101T000000 structured-activation 2 >/dev/null
sh "$script" --confirm-session-focus %1 101-20260101T000000 structured-activation "$op" tab-b two >/dev/null
snapshot=$(sh "$script" --active-snapshot)
printf '%s' "$snapshot" | grep -q '"acknowledged":\["done-b"\]' || fail 'observed B acknowledges only captured terminal'
assert_waiting %1 1
# A new visit invalidates an older claimed observation.
tmux switch-client -c proof -t %2
tmux switch-client -c proof -t %1
claim=$(sh "$script" --claim-focus-request %1 101-20260101T000000 structured-activation)
op=$(printf '%s' "$claim" | sed -n 's/.*"operationId":"\([^"]*\)".*/\1/p')
tmux switch-client -c proof -t %2
result=$(sh "$script" --confirm-session-focus %1 101-20260101T000000 structured-activation "$op" tab-b two)
printf '%s' "$result" | grep -q '"confirmed":false' || fail 'later pane visit invalidates earlier confirmation'
assert_waiting %1 1
# Navigation away before the plugin claims a focus request must prevent a native focus.
tmux switch-client -c proof -t %2
sh "$script" --focus-session "$key" proof
tmux switch-client -c proof -t %2
claim=$(sh "$script" --claim-focus-request %1 101-20260101T000000 structured-activation)
assert_eq 'superseded focus cannot reach the plugin' '' "$claim"
assert_waiting %1 1
unset TEST_TMUX_STRUCTURED

printf '%s\n' 'agent queue state regression tests passed'
