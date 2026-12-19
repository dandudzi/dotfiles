#!/bin/sh

# Serialize shared pane attention state across all tmux clients.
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

intersect() { awk -v a="$1" -v b="$2" 'BEGIN{split(b,B,",");for(i in B)w[B[i]]=1;n=split(a,A,",");for(i=1;i<=n;i++)if(A[i]!=""&&w[A[i]]&&!s[A[i]]++)print A[i]}' | paste -sd, -; }
minus() { awk -v a="$1" -v b="$2" 'BEGIN{split(b,B,",");for(i in B)d[B[i]]=1;n=split(a,A,",");for(i=1;i<=n;i++)if(A[i]!=""&&!d[A[i]]&&!s[A[i]]++)print A[i]}' | paste -sd, -; }
ids() { printf '%s\n' "$1" | tr ',' '\n' | awk 'NF&&/^[A-Za-z0-9._-]+$/&&!s[$0]++' | paste -sd, -; }
lock_path() {
  [ -n "$AGENT_ATTENTION_LOCK_PATH" ] && { printf '%s\n' "$AGENT_ATTENTION_LOCK_PATH"; return; }
  socket="$(tmux display-message -p '#{socket_path}' 2>/dev/null || true)"
  [ -n "$socket" ] || return 1
  printf '%s.agent-attention.lock\n' "$socket"
}
locked() {
  action=$1 timeout=$2; shift 2; path="$(lock_path)"
  : > "$path" 2>/dev/null || return 1
  /usr/bin/lockf -k -t "$timeout" "$path" /bin/sh "$0" --locked "$action" "$@"
}

# Bind a PID-start identifier to the foreground OpenCode process.
owner_valid() {
  pane=$1 client=$2
  [ -n "$client" ] && opencode "$pane" || return 1
  [ "$AGENT_ATTENTION_TEST_DISABLE_PROCESS_CHECK" = 1 ] && return 0
  pid="$(printf '%s' "$client" | cut -d- -f1)"; start="$(printf '%s' "$client" | cut -d- -f2-)"
  case "$pid" in ''|*[!0-9]*) return 1;; esac
  [ -n "$start" ] && kill -0 "$pid" 2>/dev/null || return 1
  actual="$(LC_ALL=C ps -p "$pid" -o lstart= 2>/dev/null | awk 'BEGIN{split("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec",m," ");for(i=1;i<=12;i++)M[m[i]]=sprintf("%02d",i)}NF==5{gsub(":","",$4);printf "%s%s%02dT%s",$5,M[$2],$3,$4}')"
  [ "$client" = "$pid-$actual" ] || return 1
  tty="$(tmux display-message -p -t "$pane" '#{pane_tty}' 2>/dev/null || true)"
  process="$(ps -p "$pid" -o tty=,pgid=,tpgid=,comm= 2>/dev/null)"
  process_tty="$(printf '%s' "$process" | awk '{print $1}')"
  process_pgid="$(printf '%s' "$process" | awk '{print $2}')"
  terminal_pgid="$(printf '%s' "$process" | awk '{print $3}')"
  process_command="$(printf '%s' "$process" | awk '{print $4}')"
  [ "$(basename "$tty")" = "$process_tty" ] && [ "$process_pgid" = "$terminal_pgid" ] && [ "$(basename "$process_command")" = opencode ]
}
clear() { for x in @agent_alert_ids @agent_acknowledged_ids @agent_working @agent_client_id @agent_activation_id @codex_alert_generation @codex_waiting; do unsetp "$1" "$x"; done; }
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
  tab="$(printf '\t')"
  tmux list-panes -a -F "#{pane_id}$tab#{pane_current_command}" | while IFS="$tab" read -r pane command; do
    if [ "$command" = opencode ]; then
      owner="$(opt "$pane" @agent_client_id)"
      [ -z "$owner" ] || owner_valid "$pane" "$owner" || clear "$pane"
    elif supported "$command"; then
      # Clear OpenCode ownership left by a pane that now runs Codex.
      [ -z "$(opt "$pane" @agent_client_id)" ] || clear "$pane"
    elif [ -n "$(opt "$pane" @agent_client_id)" ] || [ -n "$(opt "$pane" @agent_alert_ids)" ] || [ -n "$(opt "$pane" @agent_working)" ] || [ -n "$(opt "$pane" @codex_waiting)" ]; then
      clear "$pane"
    fi
  done
}
recount() {
  reconcile_panes
  count="$(valid_waiting | awk 'END { print NR + 0 }')"
  tmux set-option -gq @codex_waiting_count "$count"
  printf '%s\n' "$count"
}

mark() {
  pane=$1
  if codex "$pane"; then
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

dispose() {
  if [ "$(opt "$1" @agent_client_id)" = "$2" ] &&
    [ "$(opt "$1" @agent_activation_id)" = "$3" ]; then
    clear "$1"
  fi
  recount >/dev/null
}

acknowledge_current() {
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
  client=$1 pane=$2 id=$3 snap=$4 gen=$5; consumed=''
  consume "$client" "$pane" "$id" && consumed=$id || true
  focus="$(focus_key "$client")"
  if [ -n "$consumed" ]; then
    sets "$focus" "$pane"
    return 0
  fi
  [ "$(sopt "$focus")" = "$pane" ] && return
  sets "$focus" "$pane"; locked observe 1 "$client" "$pane" '' "$snap" "$gen" || true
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
          unsets "$option"
        fi
      done
  fi
  locked count 30 >/dev/null
}

wait_navigation() {
  client=$1
  id=$2
  attempts=0
  while [ "$attempts" -lt 20 ]; do
    [ "$(sopt "$(nav_key "$client")")" = "$id" ] || return 0
    attempts=$((attempts + 1))
    sleep .01
  done
  return 1
}

focus() {
  pane=$1
  client_name=$2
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
if [ "$1" = --locked ]; then
  a=$2; shift 2
  case "$a" in
    count) recount;; mark) mark "$1";; clear) acknowledge_current "$1";;
    register) register "$1" "$2" "$3";; publish) publish "$1" "$2" "$3" "$4" "$5";; dispose) dispose "$1" "$2" "$3";;
    begin) begin "$1" "$2" "$3";; finish) finish "$1" "$2" "$3" "$4" "$5" "$6" "$7";; observe) observe_locked "$1" "$2" "$3" "$4" "$5";; choices) choices;; active) active;; *) exit 2;;
  esac
  exit
fi
case "$1" in
  --count) locked count 30;;
  --update-count) locked count 30 >/dev/null;;
  --mark-pane) locked mark 30 "$2";;
  --clear-pane) locked clear 30 "$2";;
  --register) locked register 30 "$2" "$3" "$4";;
  --publish) locked publish 30 "$2" "$3" "$4" "$5" "$6";;
  --dispose) locked dispose 30 "$2" "$3" "$4";;
  --observe-focus) observe "$2" "$3" "$4" "$5" "$6";;
  --init-focus) init_focus "$2" "$3";;
  --choose) choose waiting "$2";;
  --choose-active) choose active "$2";;
  --focus-next)
    client=$2; target="$(locked choices 30|sed -n '1p'|awk -F '\t' '{print $NF}')"
    [ -n "$target" ] || { tmux display-message 'No agent pane needs attention'; [ -n "$client" ] && exit 1; exit; }
    focus "$target" "$client";;
  '')
    target="$(locked choices 30|sed -n '1p'|awk -F '\t' '{print $NF}')"
    [ -n "$target" ] || { tmux display-message 'No agent pane needs attention'; exit; }
    focus "$target" '';;
  *) exit 2;;
esac
