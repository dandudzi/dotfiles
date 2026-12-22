#!/bin/sh

# Serialize shared pane attention state across all tmux clients.
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
bun_bin=${BUN_BIN:-/Users/daniel/.local/share/mise/installs/bun/latest/bin/bun}
[ -x "$bun_bin" ] || bun_bin=$(command -v bun 2>/dev/null || true)
opt() { tmux show-options -p -qv -t "$1" "$2" 2>/dev/null || true; }
sopt() { tmux show-options -gqv "$1" 2>/dev/null || true; }
setp() { tmux set-option -pq -t "$1" "$2" "$3"; }
unsetp() { tmux set-option -pqu -t "$1" "$2"; }
sets() { tmux set-option -gq "$1" "$2"; }
unsets() { tmux set-option -gu "$1" 2>/dev/null || true; }
cmd() { tmux display-message -p -t "$1" '#{pane_current_command}' 2>/dev/null || true; }
supported() { case "$1" in codex|codex-*|opencode) return 0;; *) return 1;; esac; }
codex() { case "$(cmd "$1")" in codex|codex-*) return 0;; *) return 1;; esac; }
opencode() { [ "$(cmd "$1")" = opencode ]; }
key() { printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_'; }
focus_key() { printf '@agent_client_focus_%s' "$(key "$1")"; }
nav_key() { printf '@agent_navigation_%s' "$(key "$1")"; }
op_key() { printf '@agent_focus_operation_%s' "$(key "$1")"; }
visit_key() { printf '@agent_visit_%s' "$(key "$1")"; }
client_identity() { if [ -n "$1" ]; then tmux display-message -p -c "$1" '#{client_pid}-#{client_created}' 2>/dev/null; else tmux display-message -p '#{client_pid}-#{client_created}' 2>/dev/null; fi; }
client_pane() { tmux list-clients -F '#{client_pid}-#{client_created}|#{pane_id}' 2>/dev/null | awk -F '|' -v id="$1" '$1==id{print $2;exit}'; }
json_string() { printf '%s' "$1" | sed -n "s/.*\"$2\":\"\([^\"]*\)\".*/\1/p"; }

intersect() { awk -v a="$1" -v b="$2" 'BEGIN{split(b,B,",");for(i in B)w[B[i]]=1;n=split(a,A,",");for(i=1;i<=n;i++)if(A[i]!=""&&w[A[i]]&&!s[A[i]]++)print A[i]}' | paste -sd, -; }
minus() { awk -v a="$1" -v b="$2" 'BEGIN{split(b,B,",");for(i in B)d[B[i]]=1;n=split(a,A,",");for(i=1;i<=n;i++)if(A[i]!=""&&!d[A[i]]&&!s[A[i]]++)print A[i]}' | paste -sd, -; }
ids() { printf '%s\n' "$1" | tr ',' '\n' | awk 'NF&&/^[A-Za-z0-9._-]+$/&&!s[$0]++' | paste -sd, -; }
lock_path() {
  [ -n "$AGENT_ATTENTION_LOCK_PATH" ] && { printf '%s\n' "$AGENT_ATTENTION_LOCK_PATH"; return; }
  socket="$(tmux display-message -p '#{socket_path}' 2>/dev/null || true)"
  case "$socket" in /*) ;; *) return 1;; esac
  printf '%s.agent-attention.lock\n' "$socket"
}
runtime_dir() {
  [ -n "${AGENT_ATTENTION_RUNTIME_DIR:-}" ] && { printf '%s\n' "$AGENT_ATTENTION_RUNTIME_DIR"; return; }
  # SketchyBar runs outside tmux but uses the same server and private state.
  socket="$(tmux display-message -p '#{socket_path}' 2>/dev/null || true)"
  case "$socket" in /*) ;; *) return 1;; esac
  printf '%s.agent-attention\n' "$socket"
}
state_call() {
  [ -n "$bun_bin" ] || return 1
  runtime="$(runtime_dir)" || return 1
  ( umask 077; mkdir -p "$runtime" && chmod 700 "$runtime" && AGENT_ATTENTION_RUNTIME_DIR="$runtime" AGENT_ATTENTION_STATE_PATH="$runtime/state.json" "$bun_bin" "$script_dir/agent-session-state.ts" "$@" )
}
structured() { [ "$(opt "$1" @agent_harness)" = codex ] || [ "$(opt "$1" @agent_harness)" = opencode ]; }
process_start() {
  LC_ALL=C /bin/ps -p "$1" -o lstart= 2>/dev/null | awk 'BEGIN{split("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec",m," ");for(i=1;i<=12;i++)M[m[i]]=sprintf("%02d",i)}NF==5{gsub(":","",$4);printf "%s%s%02dT%s",$5,M[$2],$3,$4}'
}
legacy_identity() {
  local pane="$1" harness="$2" fallback="$3" tty pid start
  if [ "$AGENT_ATTENTION_TEST_DISABLE_PROCESS_CHECK" = 1 ]; then printf '%s' "$fallback"; return; fi
  tty="$(tmux display-message -p -t "$pane" '#{pane_tty}' 2>/dev/null)"
  pid="$(/bin/ps -t "${tty#/dev/}" -o pid=,pgid=,tpgid=,comm= 2>/dev/null | awk -v h="$harness" '$2==$3&&$2>0{n=$4;sub(/^.*\//,"",n);if(n==h||(h=="codex"&&n~/^codex-/)){print $1;exit}}')"
  start="$(process_start "$pid")"
  if [ -n "$pid" ] && [ -n "$start" ]; then printf '%s-%s' "$pid" "$start"; else printf '%s' "$fallback"; fi
}
reconcile_legacy_state() {
  local inventory pane command pid owner working wait generation directory harness identity title
  inventory="$(tmux list-panes -a -F '#{pane_id}|#{pane_current_command}|#{pane_pid}|#{@agent_client_id}|#{@agent_working}|#{@codex_waiting}|#{@codex_alert_generation}|#{pane_current_path}' 2>/dev/null)" || return
  printf '%s\n' "$inventory" | while IFS='|' read -r pane command pid owner working wait generation directory; do
    case "$command" in codex|codex-*) harness=codex;; opencode) harness=opencode;; *) continue;; esac
    identity="$owner"
    title=''
    if [ "$harness" = codex ]; then
      # Native Codex exposes the current display title through OSC, including
      # titles generated locally by the TUI and absent from app-server metadata.
      title="$(tmux display-message -p -t "$pane" '#{pane_title}' 2>/dev/null | tr '\n\t\r' '   ')"
      case "$title" in ⠋\ *|⠙\ *|⠹\ *|⠸\ *|⠼\ *|⠴\ *|⠦\ *|⠧\ *|⠇\ *|⠏\ *) working=1;; esac
    fi
    if [ -z "$identity" ]; then
      identity="$(legacy_identity "$pane" "$harness" "${pid:-$pane}")"
    fi
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$pane" "$harness" "$identity" "$working" "$wait" "$generation" "$title" "$directory"
  done | state_call --reconcile-legacy-tsv "${1:-}"
}
prune_structured_state() {
  # Consume the owners already validated by reconcile_panes under this lock.
  state_call --prune-not-live | while IFS='|' read -r pane owner activation active work; do
    [ -n "$pane" ] || continue
    expected_work=; [ "$work" != 1 ] || expected_work=1
    expected_wait=; [ -z "$active" ] || expected_wait=1
    # Compare all mirror options in one tmux request.
    if [ "$(tmux display-message -p -t "$pane" '#{@agent_active_alert_ids}|#{@agent_working}|#{@agent_alert_ids}|#{@codex_waiting}' 2>/dev/null)" != "$owner|$activation|$active|$expected_work|$active|$expected_wait" ]; then
      apply_derived "$pane" "$owner" "$activation" "$active" "$work"
    fi
  done
}
sync_structured_pane() {
  local pane="$1" owner="$2" activation="$3" derived active work
  derived="$(state_call --pane-derived "$pane" "$owner" "$activation" --shell)" || return 1
  active="$(printf '%s\n' "$derived" | sed -n '1p')"; work="$(printf '%s\n' "$derived" | sed -n '2p')"
  apply_derived "$pane" "$owner" "$activation" "$active" "$work"
}
apply_derived() {
  local pane="$1" owner="$2" activation="$3" active="$4" work="$5"
  [ "$(opt "$pane" @agent_client_id)" = "$owner" ] && [ "$(opt "$pane" @agent_activation_id)" = "$activation" ] || return 1
  if [ -n "$active" ]; then setp "$pane" @agent_alert_ids "$active"; else unsetp "$pane" @agent_alert_ids; fi
  if [ "$work" = 1 ]; then setp "$pane" @agent_working 1; else unsetp "$pane" @agent_working; fi
  setp "$pane" @agent_active_alert_ids "$owner|$activation|$active"
  unsetp "$pane" @agent_acknowledged_ids
  waiting "$pane"
}

locked() {
  action=$1 timeout=$2; shift 2; path="$(lock_path)"
  : > "$path" 2>/dev/null || return 1
  /usr/bin/lockf -k -t "$timeout" "$path" /bin/sh "$0" --locked "$action" "$@"
}

# Verify that the owner still occupies the foreground of the same pane terminal.
owner_valid() {
  local pane="$1" client="$2" harness="${3:-opencode}" pid start tty command
  [ -n "$client" ] || return 1
  command="${4:-$(cmd "$pane")}"; tty="${5:-}"
  case "$harness:$command" in codex:codex|codex:codex-*|opencode:opencode) ;; *) return 1;; esac
  [ "$AGENT_ATTENTION_TEST_DISABLE_PROCESS_CHECK" = 1 ] && return 0
  pid="${client%%-*}"; start="${client#*-}"
  case "$pid" in ''|*[!0-9]*) return 1;; esac
  [ -n "$start" ] && kill -0 "$pid" 2>/dev/null || return 1
  [ -n "$tty" ] || tty="$(tmux display-message -p -t "$pane" '#{pane_tty}' 2>/dev/null || true)"
  # One process listing verifies the start time, terminal, foreground group and command.
  LC_ALL=C /bin/ps -p "$pid" -o tty=,pgid=,tpgid=,lstart=,comm= 2>/dev/null |
    awk -v tty="${tty#/dev/}" -v start="$start" -v harness="$harness" '
      BEGIN {split("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec",m," ");for(i in m)M[m[i]]=sprintf("%02d",i)}
      NF>=9 {
        gsub(":","",$7); actual=sprintf("%s%s%02dT%s",$8,M[$5],$6,$7)
        command=$9;sub(/^.*\//,"",command)
        if ($1==tty && $2>0 && $2==$3 && actual==start && (command==harness || (harness=="codex" && command~/^codex-/))) valid=1
      }
      END {exit !valid}'
}
clear() { for x in @agent_alert_ids @agent_active_alert_ids @agent_acknowledged_ids @agent_working @agent_client_id @agent_activation_id @agent_harness @codex_alert_generation @codex_waiting; do unsetp "$1" "$x"; done; }
waiting() { [ -n "$(minus "$(opt "$1" @agent_alert_ids)" "$(opt "$1" @agent_acknowledged_ids)")" ] && setp "$1" @codex_waiting 1 || unsetp "$1" @codex_waiting; }
valid_waiting() {
  tab="$(printf '\t')"
  tmux list-panes -a -F "#{pane_id}$tab#{pane_current_command}$tab#{@codex_waiting}" | while IFS="$tab" read -r pane command flag; do
    [ "$flag" = 1 ] || continue
    if ! supported "$command"; then unsetp "$pane" @codex_waiting; continue; fi
    if [ "$command" = opencode ] && ! owner_valid "$pane" "$(opt "$pane" @agent_client_id)"; then clear "$pane"; continue; fi
    printf '%s\n' "$pane"
  done
}
reconcile_panes() {
  local inventory pane command owner harness alerts work waiting_flag tty activation
  inventory="$(tmux list-panes -a -F '#{pane_id}|#{pane_current_command}|#{@agent_client_id}|#{@agent_harness}|#{@agent_alert_ids}|#{@agent_working}|#{@codex_waiting}|#{pane_tty}|#{@agent_activation_id}' 2>/dev/null)" || return
  printf '%s\n' "$inventory" | while IFS='|' read -r pane command owner harness alerts work waiting_flag tty activation; do
    case "$harness" in codex|opencode)
      if owner_valid "$pane" "$owner" "$harness" "$command" "$tty"; then
        [ -z "$activation" ] || printf '%s\t%s\t%s\n' "$pane" "$owner" "$activation"
      else clear "$pane"; fi
      continue;;
    esac
    if [ "$command" = opencode ]; then
      [ -z "$owner" ] || owner_valid "$pane" "$owner" opencode "$command" "$tty" || clear "$pane"
    elif supported "$command"; then
      [ -z "$owner" ] || clear "$pane"
    elif [ -n "$owner$alerts$work$waiting_flag" ]; then clear "$pane"; fi
  done
}
reconcile_state() {
  local live
  live="$(reconcile_panes)" || return 1
  printf '%s\n' "$live" | prune_structured_state || true
  if [ "${1:-}" = --snapshot ]; then
    reconcile_legacy_state --snapshot
  else
    reconcile_legacy_state >/dev/null || true
  fi
}
recount() {
  reconcile_state
  count="$(valid_waiting | awk 'END { print NR + 0 }')"
  tmux set-option -gq @codex_waiting_count "$count"
  printf '%s\n' "$count"
}

mark() {
  pane=$1
  if codex "$pane"; then
    if [ "$(opt "$pane" @agent_harness)" = codex ] && owner_valid "$pane" "$(opt "$pane" @agent_client_id)" codex; then return; fi
    [ -z "$(opt "$pane" @agent_client_id)" ] || clear "$pane"
    generation="$(date +%s)-$$-$(printf '%s' "$pane" | tr -d %)"
    setp "$pane" @agent_alert_ids "codex-$generation"
    unsetp "$pane" @agent_acknowledged_ids
    setp "$pane" @codex_alert_generation "$generation"
    waiting "$pane"
  fi
  recount >/dev/null
}

register() {
  pane=$1
  client=$2
  activation=$3
  harness=${4:-}
  if [ -n "$harness" ]; then
    case "$harness" in codex|opencode) ;; *) return 1;; esac
    owner_valid "$pane" "$client" "$harness" || return 1
    registered="$(state_call --register "$pane" "$client" "$activation" "$harness")" || return 1
    setp "$pane" @agent_client_id "$client"; setp "$pane" @agent_activation_id "$activation"; setp "$pane" @agent_harness "$harness"
    unsetp "$pane" @codex_alert_generation
    sync_structured_pane "$pane" "$client" "$activation" || return 1
    recount >/dev/null
    printf '%s\n' "$registered"
    return
  fi
  owner_valid "$pane" "$client" || return 1
  if [ "$(opt "$pane" @agent_client_id)" != "$client" ]; then
    clear "$pane"
    setp "$pane" @agent_client_id "$client"
  fi
  setp "$pane" @agent_activation_id "$activation"
  recount >/dev/null
  opt "$pane" @agent_alert_ids
}

publish() {
  pane=$1
  client=$2
  activation=$3
  work=$4
  active="$(ids "$5")"
  [ "$(opt "$pane" @agent_client_id)" = "$client" ] &&
    [ "$(opt "$pane" @agent_activation_id)" = "$activation" ] &&
    owner_valid "$pane" "$client" || return 1

  # Retain acknowledgements only for alerts that still exist.
  acknowledged="$(intersect "$active" "$(opt "$pane" @agent_acknowledged_ids)")"
  setp "$pane" @agent_alert_ids "$active"
  if [ -n "$acknowledged" ]; then
    setp "$pane" @agent_acknowledged_ids "$acknowledged"
  else
    unsetp "$pane" @agent_acknowledged_ids
  fi
  if [ "$work" = 1 ]; then
    setp "$pane" @agent_working 1
  else
    unsetp "$pane" @agent_working
  fi
  waiting "$pane"
  recount >/dev/null
}

publish_sessions() {
  pane=$1 client=$2 activation=$3 revision=$4
  [ "$(opt "$pane" @agent_client_id)" = "$client" ] && [ "$(opt "$pane" @agent_activation_id)" = "$activation" ] && structured "$pane" || return 1
  owner_valid "$pane" "$client" "$(opt "$pane" @agent_harness)" || return 1
  state_call --publish-sessions "$pane" "$client" "$activation" "$revision" || return 1
  sync_structured_pane "$pane" "$client" "$activation"
  recount >/dev/null
}

dispose() {
  state_call --dispose "$1" "$2" "$3" >/dev/null 2>&1 || true
  if [ "$(opt "$1" @agent_client_id)" = "$2" ] &&
    [ "$(opt "$1" @agent_activation_id)" = "$3" ]; then
    clear "$1"
  fi
  recount >/dev/null
}

acknowledge_current() {
  structured "$1" && return 1
  active="$(opt "$1" @agent_alert_ids)"
  [ -n "$active" ] && setp "$1" @agent_acknowledged_ids "$active"
  waiting "$1"
  recount >/dev/null
}
begin() {
  pane=$1
  client=$2
  focus_pid=$3
  supported "$(cmd "$pane")" || return 1
  id="$(date +%s)-$$-$(printf '%s' "$pane" | tr -d %)"
  reservation_key="$(op_key "$client")"
  previous="$(sopt "$reservation_key")"
  previous_pid="$(printf '%s' "$previous" | cut -d'|' -f2)"
  if [ -n "$previous_pid" ] && kill -0 "$previous_pid" 2>/dev/null; then
    return 75
  fi
  owner="$(opt "$pane" @agent_client_id)"
  snapshot="$(opt "$pane" @agent_alert_ids)"
  generation="$(opt "$pane" @codex_alert_generation)"
  state_call --invalidate-client "$client" >/dev/null 2>&1 || true
  sets "$reservation_key" "$id|$focus_pid|$pane|$owner|$snapshot|$generation"
  printf '%s|%s|%s|%s\n' "$id" "$owner" "$snapshot" "$generation"
}

finish() {
  pane=$1
  client=$2
  id=$3
  owner=$4
  snapshot=$5
  generation=$6
  success=$7
  reservation_key="$(op_key "$client")"
  reservation="$(sopt "$reservation_key")"
  [ "$(printf '%s' "$reservation" | cut -d'|' -f1)" = "$id" ] || return 0
  if [ "$success" = 1 ] &&
    { [ -z "$owner" ] || [ "$(opt "$pane" @agent_client_id)" = "$owner" ]; } &&
    { [ -z "$generation" ] || [ "$(opt "$pane" @codex_alert_generation)" = "$generation" ]; }; then
    selected_alerts="$(intersect "$(opt "$pane" @agent_alert_ids)" "$snapshot")"
    acknowledged="$(ids "$(opt "$pane" @agent_acknowledged_ids),$selected_alerts")"
    [ -z "$acknowledged" ] || setp "$pane" @agent_acknowledged_ids "$acknowledged"
    waiting "$pane"
  fi
  unsets "$reservation_key"
  recount >/dev/null
}

consume() {
  client=$1 pane=$2 id=$3; [ -n "$id" ] && [ "$(sopt "$(nav_key "$client")")" = "$id" ] || return 1
  rec="$(sopt "$(op_key "$client")")"; target="$(printf '%s' "$rec"|cut -d'|' -f3)"
  [ "$(printf '%s' "$rec"|cut -d'|' -f1)" = "$id" ] && [ "$target" = "$pane" ] || return 1
  unsets "$(nav_key "$client")"
}
observe_locked() {
  client=$1 pane=$2 id=$3 snap=$4 gen=$5
  if [ -n "$id" ]; then rec="$(sopt "$(op_key "$client")")"; target="$(printf '%s' "$rec"|cut -d'|' -f3)"; [ "$(printf '%s' "$rec"|cut -d'|' -f1)" = "$id" ] && [ "$target" = "$pane" ] && { recount >/dev/null; return; }; fi
  if [ -z "$gen" ] || [ "$(opt "$pane" @codex_alert_generation)" = "$gen" ]; then got="$(intersect "$(opt "$pane" @agent_alert_ids)" "$snap")"; ack="$(ids "$(opt "$pane" @agent_acknowledged_ids),$got")"; [ -n "$ack" ] && setp "$pane" @agent_acknowledged_ids "$ack"; waiting "$pane"; fi
  recount >/dev/null
}
observe() {
  local client="$1" pane="$2" marker="$3" snap="$4" gen="$5" atomic="${6:-}" visit rec deadline
  # Only the matching explicit navigation hook consumes its reservation. Record
  # the visit before any bounded lock wait so duplicate hooks stay inert.
  if consume "$client" "$pane" "$marker"; then
    rec="$(sopt "$(op_key "$client")")"; visit="$(printf '%s' "$rec" | cut -d'|' -f7)"
    sets "$(focus_key "$client")" "$pane"
    sets "$(visit_key "$client")" "${visit:-$(date +%s)-$$}"
    return 0
  fi
  [ "$(sopt "$(focus_key "$client")")" != "$pane" ] || return 0
  visit="$(date +%s)-$$"; deadline=$(( $(date +%s) * 1000 + 3000 ))
  sets "$(focus_key "$client")" "$pane"; sets "$(visit_key "$client")" "$visit"
  if structured "$pane"; then
    [ -n "$atomic" ] || return 0
    locked observe-structured 1 "$client" "$pane" "$visit" "$atomic" "$deadline" >/dev/null 2>&1 || true
  else
    locked observe 1 "$client" "$pane" '' "$snap" "$gen" || true
  fi
}
observe_structured() {
  local client="$1" pane="$2" visit="$3" atomic="$4" deadline="$5" owner activation harness scoped
  [ "$(sopt "$(visit_key "$client")")" = "$visit" ] && [ "$(client_pane "$client")" = "$pane" ] || return 1
  owner="$(opt "$pane" @agent_client_id)"; activation="$(opt "$pane" @agent_activation_id)"; harness="$(opt "$pane" @agent_harness)"
  owner_valid "$pane" "$owner" "$harness" || return 1
  case "$atomic" in "$owner"'|'"$activation"'|'*) ;; *) return 1;; esac
  scoped="${atomic#*|*|}"
  if [ "$harness" = codex ]; then
    state_call --invalidate-client "$client" >/dev/null || return 1
    ack_structured_codex "$pane" "$owner" "$activation" "$scoped"
  else
    state_call --observe-pane "$pane" "$owner" "$activation" "$client" "$visit" "$scoped" "$deadline" >/dev/null
  fi
}

seed() {
  if [ -n "$1" ] && [ -n "$2" ] && [ -z "$(sopt "$(focus_key "$1")")" ]; then
    sets "$(focus_key "$1")" "$2"
  fi
}

init_focus() {
  if [ -n "$1" ] && [ -n "$2" ]; then
    seed "$1" "$2"
  else
    tab="$(printf '\t')"
    tmux list-clients -F "#{client_pid}-#{client_created}${tab}#{pane_id}" 2>/dev/null |
      while IFS="$tab" read -r client pane; do
        seed "$client" "$pane"
      done
    # Client lifetime keys are unique, so detached clients no longer need a visit record.
    tmux show-options -g 2>/dev/null | awk '$1 ~ /^@agent_client_focus_/ { print $1 }' |
      while IFS= read -r option; do
        client="${option#@agent_client_focus_}"
        if ! tmux list-clients -F '#{client_pid}-#{client_created}' 2>/dev/null | grep -Fxq "$client"; then
          unsets "$option"; unsets "$(visit_key "$client")"
        fi
      done
  fi
  locked count 30 >/dev/null
}

wait_navigation() {
  local client="$1" id="$2" limit="${3:-20}" attempts=0
  while [ "$attempts" -lt "$limit" ]; do
    [ "$(sopt "$(nav_key "$client")")" = "$id" ] || return 0
    attempts=$((attempts + 1))
    sleep .01
  done
  return 1
}

focus() {
  pane=$1
  client_name=$2
  if structured "$pane"; then
    owner="$(opt "$pane" @agent_client_id)"; activation="$(opt "$pane" @agent_activation_id)"
    session_key="$(locked first-waiting-key 30 "$pane" "$owner" "$activation")" || return 1
    [ -n "$session_key" ] || return 1
    focus_session "$session_key" "$client_name"
    return
  fi
  if [ -n "$client_name" ]; then
    client="$(tmux display-message -p -c "$client_name" '#{client_pid}-#{client_created}' 2>/dev/null || true)"
  else
    client="$(tmux display-message -p '#{client_pid}-#{client_created}' 2>/dev/null || true)"
  fi

  # Another explicit operation for this client must finish first.
  retries=0
  while :; do
    selection="$(locked begin 30 "$pane" "$client" "$$")"
    result=$?
    [ "$result" = 0 ] && break
    [ "$result" = 75 ] && [ "$retries" -lt 20 ] || return 1
    retries=$((retries + 1))
    sleep .05
  done
  id="$(printf '%s' "$selection" | cut -d'|' -f1)"
  owner="$(printf '%s' "$selection" | cut -d'|' -f2)"
  snapshot="$(printf '%s' "$selection" | cut -d'|' -f3)"
  generation="$(printf '%s' "$selection" | cut -d'|' -f4)"
  [ -n "$id" ] || return 1

  # Keep the navigation outside the shared lock so its hook can run.
  sets "$(nav_key "$client")" "$id"
  if [ -n "$client_name" ]; then
    tmux switch-client -c "$client_name" -t "$pane"
  else
    tmux switch-client -t "$pane"
  fi
  result=$?
  if [ "$result" = 0 ]; then
    if ! wait_navigation "$client" "$id"; then
      current="$(tmux display-message -p -c "$client_name" '#{pane_id}' 2>/dev/null || true)"
      [ "$current" != "$pane" ] || sets "$(focus_key "$client")" "$pane"
      [ "$(sopt "$(nav_key "$client")")" != "$id" ] || unsets "$(nav_key "$client")"
    fi
    locked finish 30 "$pane" "$client" "$id" "$owner" "$snapshot" "$generation" 1
    return
  fi
  [ "$(sopt "$(nav_key "$client")")" != "$id" ] || unsets "$(nav_key "$client")"
  locked finish 30 "$pane" "$client" "$id" "$owner" "$snapshot" "$generation" 0
  return 1
}

choices() {
  recount >/dev/null
  tab="$(printf '\t')"
  valid_waiting | while IFS= read -r pane; do
    tmux display-message -p -t "$pane" "#{session_name}:#{window_index}.#{pane_index}$tab#{pane_id}"
  done
}

active() {
  recount >/dev/null
  tab="$(printf '\t')"; tmux list-panes -a -F "#{pane_current_command}$tab#{pane_title}$tab#{session_name}:#{window_index}.#{pane_index}$tab#{pane_id}$tab#{@agent_working}" | awk -F "$tab" '$1=="opencode"{print ($5=="1"?"◌ ":"")$3 FS $4}$1=="codex"||$1~/^codex-/{m="";if($2~/^(⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏)[[:space:]]/){split($2,a," ");m=a[1]" "}print m $3 FS $4}'
}
choose() {
  type=$1 client=$2; [ "$type" = waiting ] && list="$(locked choices 30)" || list="$(locked active 30)"
  [ -n "$list" ] || list="No agent pane needs attention"
  if [ "$type" = waiting ]; then target="$(printf '%s\n' "$list"|gum filter --limit 1 --no-show-help --header 'Agent panes needing attention' --placeholder 'Filter panes' --prompt '⚡ ')"; else target="$(printf '%s\n' "$list"|fzf --height=100% --layout=reverse --no-info --header 'Active agent panes' --ghost 'Filter active agent panes' --prompt '⚡ ' --bind left-click:accept)"; fi || return
  target="$(printf '%s\n' "$target"|awk -F '\t' 'NF>=2{print $NF;exit}')"; [ -n "$target" ] || { tmux display-message 'No agent pane needs attention'; return; }; focus "$target" "$client"
}
focus_session() {
  local session_key="$1" client_name="$2" client record pane operation deadline result
  client="$(client_identity "$client_name")" || return 1
  [ -n "$client" ] || return 1
  deadline=$(( $(date +%s) * 1000 + 5000 ))
  record="$(locked prepare-focus-session 30 "$session_key" "$client" "$$" "$deadline")" || return 1
  pane="$(json_string "$record" pane)"; operation="$(json_string "$record" operationId)"
  [ -n "$pane" ] || return 1
  if [ -z "$operation" ]; then
    if structured "$pane"; then
      if [ -n "$client_name" ]; then tmux switch-client -c "$client_name" -t "$pane"; else tmux switch-client -t "$pane"; fi
    else focus "$pane" "$client_name"; fi
    return
  fi
  # An already selected pane has no navigation hook to wait for. The prepared
  # visit still needs confirmation for the selected Codex session or OpenCode tab.
  if [ "$(client_pane "$client")" = "$pane" ]; then
    locked finish-focus-session 30 "$operation" 0
    return
  fi
  sets "$(nav_key "$client")" "$operation"
  if [ -n "$client_name" ]; then tmux switch-client -c "$client_name" -t "$pane"; else tmux switch-client -t "$pane"; fi
  result=$?
  if [ "$result" = 0 ]; then wait_navigation "$client" "$operation" 80 || true; fi
  [ "$(sopt "$(nav_key "$client")")" != "$operation" ] || unsets "$(nav_key "$client")"
  locked finish-focus-session 30 "$operation" "$result"
}
prepare_focus_session() {
  local session_key="$1" client="$2" pid="$3" deadline="$4" lookup pane owner activation harness previous previous_pid visit record operation
  lookup="$(state_call --lookup-key "$session_key")" || return 1
  pane="$(json_string "$lookup" pane)"; [ -n "$pane" ] && supported "$(cmd "$pane")" || return 1
  if [ "$(json_string "$lookup" owner)" = '' ]; then printf '%s\n' "$lookup"; return; fi
  owner="$(json_string "$lookup" owner)"; activation="$(json_string "$lookup" activation)"; harness="$(json_string "$lookup" harness)"
  [ "$(opt "$pane" @agent_client_id)" = "$owner" ] && [ "$(opt "$pane" @agent_activation_id)" = "$activation" ] && owner_valid "$pane" "$owner" "$harness" || return 1
  previous="$(sopt "$(op_key "$client")")"; previous_pid="$(printf '%s' "$previous" | cut -d'|' -f2)"
  if [ -n "$previous_pid" ] && kill -0 "$previous_pid" 2>/dev/null; then return 75; fi
  visit="$(date +%s)-$pid"
  record="$(state_call --request-focus-key "$session_key" "$client" "$visit" "$deadline")" || return 1
  operation="$(json_string "$record" operationId)"; [ -n "$operation" ] || return 1
  sets "$(op_key "$client")" "$operation|$pid|$pane|$owner|||$visit"
  # A same-pane selection may not emit a tmux selection hook.
  if [ "$(client_pane "$client")" = "$pane" ]; then sets "$(focus_key "$client")" "$pane"; sets "$(visit_key "$client")" "$visit"; fi
  printf '%s\n' "$record"
}
request_current() {
  local record="$1" client visit pane owner activation harness
  client="$(json_string "$record" client)"; visit="$(json_string "$record" visit)"; pane="$(json_string "$record" pane)"
  owner="$(json_string "$record" owner)"; activation="$(json_string "$record" activation)"; harness="$(json_string "$record" harness)"
  [ -n "$client" ] && [ -n "$visit" ] && [ "$(client_pane "$client")" = "$pane" ] && [ "$(sopt "$(visit_key "$client")")" = "$visit" ] &&
    [ "$(opt "$pane" @agent_client_id)" = "$owner" ] && [ "$(opt "$pane" @agent_activation_id)" = "$activation" ] && owner_valid "$pane" "$owner" "$harness"
}
finish_focus_session() {
  local operation="$1" result="$2" record client pane owner activation harness
  record="$(state_call --request-info "$operation")" || return 1
  [ -n "$record" ] || return 0
  client="$(json_string "$record" client)"; pane="$(json_string "$record" pane)"; owner="$(json_string "$record" owner)"; activation="$(json_string "$record" activation)"; harness="$(json_string "$record" harness)"
  if [ "$(printf '%s' "$(sopt "$(op_key "$client")")" | cut -d'|' -f1)" = "$operation" ]; then unsets "$(op_key "$client")"; fi
  if [ "$result" != 0 ] || ! request_current "$record"; then state_call --expire-focus-request "$pane" "$owner" "$activation" "$operation" >/dev/null || true; return 0; fi
  state_call --ready-focus "$operation" >/dev/null || return 1
  if [ "$harness" = codex ]; then
    state_call --confirm-codex-focus "$operation" >/dev/null || return 1
    sync_structured_pane "$pane" "$owner" "$activation" || return 1
    recount >/dev/null
  fi
}
claim_focus_request() {
  local record operation
  owner_valid "$1" "$2" "$(opt "$1" @agent_harness)" || return 1
  record="$(state_call --claim-focus-request "$1" "$2" "$3")" || return 1
  [ -n "$record" ] || return 0
  if ! request_current "$record"; then
    operation="$(json_string "$record" operationId)"
    state_call --expire-focus-request "$1" "$2" "$3" "$operation" >/dev/null
    return
  fi
  printf '%s\n' "$record"
}
first_waiting_key() { state_call --first-waiting-key "$1"; }
active_snapshot() { reconcile_state --snapshot; }
confirm_session_focus() {
  local record result
  record="$(state_call --request-info "$4")" || return 1
  if [ -z "$record" ] || ! request_current "$record"; then printf '%s\n' '{"confirmed":false}'; return; fi
  result="$(state_call --confirm-session-focus "$1" "$2" "$3" "$4" "$5" "$6")" || return 1
  sync_structured_pane "$1" "$2" "$3" || return 1
  recount >/dev/null
  printf '%s\n' "$result"
}
expire_focus_request() { state_call --expire-focus-request "$1" "$2" "$3" "${4:-}"; }
observe_tab() {
  local result
  owner_valid "$1" "$2" "$(opt "$1" @agent_harness)" || return 1
  tmux list-clients -F '#{pane_id}' 2>/dev/null | grep -Fxq "$1" || return 1
  result="$(state_call --observe-tab "$1" "$2" "$3" "$4" "$5")" || return 1
  sync_structured_pane "$1" "$2" "$3" || return 1
  recount >/dev/null
  printf '%s\n' "$result"
}
ack_structured_codex() {
  state_call --ack-pane-scoped "$1" "$2" "$3" "$4" >/dev/null || return 1
  sync_structured_pane "$1" "$2" "$3" || return 1
  recount >/dev/null
}

if [ "$1" = --locked ]; then
  a=$2; shift 2
  case "$a" in
    count) recount;; mark) mark "$1";; clear) acknowledge_current "$1";;
    register) register "$1" "$2" "$3" "${4:-}";; publish) publish "$1" "$2" "$3" "$4" "$5";; publish-sessions) publish_sessions "$1" "$2" "$3" "$4";; dispose) dispose "$1" "$2" "$3";;
    claim-focus-request) claim_focus_request "$1" "$2" "$3";; prepare-focus-session) prepare_focus_session "$1" "$2" "$3" "$4";; finish-focus-session) finish_focus_session "$1" "$2";; first-waiting-key) first_waiting_key "$1";; confirm-session-focus) confirm_session_focus "$1" "$2" "$3" "$4" "$5" "$6";; expire-focus-request) expire_focus_request "$1" "$2" "$3" "${4:-}";; observe-tab) observe_tab "$1" "$2" "$3" "$4" "$5";; observe-structured) observe_structured "$1" "$2" "$3" "$4" "$5";; active-snapshot) active_snapshot;;
    begin) begin "$1" "$2" "$3";; finish) finish "$1" "$2" "$3" "$4" "$5" "$6" "$7";; observe) observe_locked "$1" "$2" "$3" "$4" "$5";; choices) choices;; active) active;; *) exit 2;;
  esac
  exit
fi
case "$1" in
  --count) locked count 30;;
  --update-count) locked count 30 >/dev/null;;
  --mark-pane) locked mark 30 "$2";;
  --clear-pane) locked clear 30 "$2";;
  --register) locked register 30 "$2" "$3" "$4" "${5:-}";;
  --publish) locked publish 30 "$2" "$3" "$4" "$5" "$6";;
  --publish-sessions) locked publish-sessions 30 "$2" "$3" "$4" "$5";;
  --claim-focus-request) locked claim-focus-request 1 "$2" "$3" "$4";;
  --confirm-session-focus) locked confirm-session-focus 1 "$2" "$3" "$4" "$5" "$6" "$7";;
  --expire-focus-request) locked expire-focus-request 1 "$2" "$3" "$4" "${5:-}";;
  --observe-tab) locked observe-tab 1 "$2" "$3" "$4" "$5" "$6";;
  --active-snapshot) locked active-snapshot 30;;
  --active-rows) exec "$bun_bin" "$script_dir/agent-panel.ts" rows "${2:-}";;
  --focus-session) focus_session "$2" "${3:-}";;
  --dispose) locked dispose 30 "$2" "$3" "$4";;
  --observe-focus) observe "$2" "$3" "$4" "$5" "$6" "${7:-}";;
  --init-focus) init_focus "$2" "$3";;
  --choose) choose waiting "$2";;
  --choose-active) exec "$bun_bin" "$script_dir/agent-panel.ts" choose "${2:-}";;
  --focus-next)
    client=$2; target="$(locked choices 30|sed -n '1p'|awk -F '\t' '{print $NF}')"
    if [ -z "$target" ]; then
      tmux display-message 'No agent pane needs attention'
      # Tmux bindings treat an empty queue as a normal result. SketchyBar
      # needs a nonzero result to avoid activating Kitty without a target.
      if [ "${3:-}" = --allow-empty ] || [ -z "$client" ]; then exit 0; fi
      exit 1
    fi
    focus "$target" "$client";;
  '')
    target="$(locked choices 30|sed -n '1p'|awk -F '\t' '{print $NF}')"
    [ -n "$target" ] || { tmux display-message 'No agent pane needs attention'; exit; }
    focus "$target" '';;
  *) exit 2;;
esac
