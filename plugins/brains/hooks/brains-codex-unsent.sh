#!/usr/bin/env bash
# brains plugin — Codex turns whose first request may have failed. Registered on
# UserPromptSubmit and Stop, beside the mcp_tool hooks of codex-capture-hooks.json, and
# called with "start" by brains-start.sh, only to see the settings of a new session.
#
# Codex calls each mcp_tool hook once and shows its result to no other hook. So this
# hook records every turn, and now and then a background part sends the recorded turns
# again. The server knows which ones it has, and stores only the others. The request
# goes through `codex app-server`, so Codex uses its own sign-in for it.
#
#   unsent-codex/<tries>-<ms>-<pid>   one turn: turn id, session, role, hash, length,
#                                     time, start of the Codex process, where Codex
#                                     keeps its sign-in, the id that the server gets
#                                     ("-" before the first send), folder, transcript
#   unsent-codex/.run                 when the last send started
#   unsent-codex/.lock                the pid of the send that runs now
#   unsent-codex/.skip                where the next send goes on, after one that stored nothing
#   unsent-codex/.other               where and when a setting last changed the brains server
#   unsent-codex/.store               where Codex kept its sign-in at the last hook
#
# FOUR INVARIANTS:
#
#   C1. No chat text and no token is written here, and no Codex sign-in is read.
#       Directories are 700 and files are 600. The hash of the full text stays in the
#       record: it finds the text again, and its reader could try passwords. The server
#       gets a hash of the text without its secrets, made with a key that stays here.
#   C2. A turn is recorded only while both capture hooks are trusted and on, and the
#       sender asks Codex for that again. When they are off, the records are deleted.
#   C3. A turn goes only to the account that made it. The server stores it only when the
#       sign-in is older than the Codex process that made it, because a newer one can be
#       another account's. Nothing here can tell whether it is, so a new sign-in to the same
#       account loses the unsent turns too, and so does one from up to MARGIN_SECONDS before
#       the process started. A turn is not recorded while a setting of the
#       user or of the project changes the brains server, nor later by a Codex process from
#       that time. The sender does not start while the user's settings do that, and drops a
#       turn when the place of the sign-in changed or when Codex uses other brains settings
#       in its folder.
#   C4. Nothing here delays the turn or prints: the send runs in the background.
set -u

KEEP_DAYS=7
SLOT_SECONDS=600    # from one start of a send to the next
MIN_AGE=60          # the server refuses a younger turn: its first request can still arrive
RUN_SECONDS=45
CALL_SECONDS=20
CONNECT_SECONDS=10
MARGIN_SECONDS=70   # longer than one send, so a sign-in during it is never the older one
MAX_TRIES=9         # one digit, because the name sorts by it
CAPTURE_KEY="hooks/codex-capture-hooks.json"
CONFIG="${CODEX_HOME:-$HOME/.codex}/config.toml"

[ -n "${PLUGIN_ROOT:-}" ] && command -v jq >/dev/null 2>&1 || exit 0
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/brains-unsent.sh
. "$HOOK_DIR/lib/brains-unsent.sh" || exit 0

STATE="${BRAINS_STATE_DIR:-${PLUGIN_DATA:-}}"
[ -n "$STATE" ] || exit 0
DIR="$STATE/unsent-codex"
log() { printf '[%s] [codex] %s\n' "$(date -u +%FT%TZ)" "$*" >>"$STATE/brains.log" 2>/dev/null; }

# <plugin>@<marketplace>, from .../plugins/cache/<marketplace>/<plugin>/<version>.
plugin_id() {
  local p m
  p="${PLUGIN_ROOT%/*}"; m="${p%/*}"
  printf '%s@%s' "${p##*/}" "${m##*/}"
}

# `env LC_ALL=C`, and not `LC_ALL=C`: bash 5 on macOS can crash when it resets the variable
# in a subshell and LANG is not set.
capture_on() {
  [ -r "$CONFIG" ] || return 1
  env LC_ALL=C awk -v a="[hooks.state.\"$1:$CAPTURE_KEY:user_prompt_submit:0:0\"]" \
               -v b="[hooks.state.\"$1:$CAPTURE_KEY:stop:0:0\"]" '
    /^[ \t]*\[/ { at = index($0, a) ? 1 : index($0, b) ? 2 : 0; next }
    at && /^[ \t]*trusted_hash[ \t]*=/ { trusted[at] = 1 }
    at && /^[ \t]*enabled[ \t]*=[ \t]*false/ { off = 1 }
    END { exit !(trusted[1] && trusted[2] && !off) }' "$CONFIG" 2>/dev/null
}

# True when a config file changes the brains server, for example to another account or to
# off. The approval settings of single tools do not count.
changes_brains() {  # config file
  [ -r "$1" ] || return 0
  env LC_ALL=C awk '
    # Adds a line to key, without the texts that are values. Keeps in depth and quote whether
    # a list, a table or a text goes on in the next line.
    function scan(s,   i, c, from) {
      for (i = 1; i <= length(s); i++) {
        c = substr(s, i, 1)
        if (quote != "") {
          if (c == "\\" && index(quote, "\"")) { i++; continue }
          if (substr(s, i, length(quote)) != quote) continue
          c = substr(quote, 1, 1)
          i += length(quote) - 1
          # A long text can end with one or two quotes of its own.
          if (length(quote) == 3) while (substr(s, i + 1, 1) == c) i++
          else if (substr(s, i + 1) ~ /^[ \t]*[.=]/) key = key substr(s, from, i - from + 1)
          quote = ""
        } else if (c == "#") break
        else if (c == "\"" || c == "\047") {
          from = i; quote = (substr(s, i, 3) == c c c) ? c c c : c
          i += length(quote) - 1
        } else {
          key = key c
          if (c == "[" || c == "{") depth++
          else if ((c == "]" || c == "}") && depth > 0) depth--
        }
      }
      if (length(quote) == 1) quote = ""
      key = key " "
    }
    {
      if (depth > 0 || quote != "") scan($0)
      else if (/^[ \t]*#/) next
      else if (/^[ \t]*\[/) { at = $0; key = "" }
      else { key = ""; scan($0) }
      path = at " " key
      gsub(/brains["\047 \t]*\.[ \t]*["\047]?tools/, "", path)
    }
    path ~ /mcp_servers.*[^A-Za-z0-9_-]brains([^A-Za-z0-9_-]|$)/ { found = 1 }
    # A file that ends inside a list or a text was not understood.
    END { exit !(found || depth > 0 || quote != "") }' "$1" 2>/dev/null
}

project_changes_brains() {  # folder of the turn
  local dir
  dir="$1"
  while :; do
    if [ -e "$dir/.codex/config.toml" ] && [ ! "$dir/.codex/config.toml" -ef "$CONFIG" ] &&
       { changes_brains "$dir/.codex/config.toml" || grep -q mcp_oauth "$dir/.codex/config.toml"; }; then
      note_other "$dir"
      return 0
    fi
    [ -n "$dir" ] || return 1
    dir="${dir%/*}"
  done
}

# Codex reads its settings when it starts, so a process can go on with settings that are
# gone from the file. Keeps the last time that a setting in this folder changed brains.
note_other() {  # folder, "/" for the settings of the user
  local at dir
  private_dir || return 0
  ( umask 077
    { [ ! -f "$DIR/.other" ] || while IFS=$'\t' read -r at dir; do
        [ "$dir" = "$1" ] || printf '%s\t%s\n' "$at" "$dir"
      done <"$DIR/.other"
      printf '%s\t%s\n' "$(date +%s)" "${1:-/}"; } >"$DIR/.other.$$" && mv -f "$DIR/.other.$$" "$DIR/.other" ) 2>/dev/null
}

was_other() {  # start of the Codex process, folder of the turn
  local at dir
  [ -f "$DIR/.other" ] || return 1
  while IFS=$'\t' read -r at dir; do
    case "$at" in ''|*[!0-9]*) continue ;; esac
    [ $((at + 2)) -ge "$1" ] || continue   # the start is a rounded time
    [ "$dir" != "/" ] || return 0
    case "$2/" in "$dir"/*) return 0 ;; esac
  done <"$DIR/.other"
  return 1
}

# The place where Codex keeps its sign-ins: another one can hold another account.
sign_in_store() {
  local line
  line=$(grep -E '^[[:space:]]*"?mcp_oauth_credentials_store' "$CONFIG" 2>/dev/null | sed 's/#.*//' | tr -cd 'A-Za-z0-9_=')
  printf '%s' "${line:--}"
}

# Notes brains settings that can belong to another account, so that no Codex process from
# before this moment records a turn. Sets OTHER.
see_settings() {
  local store last
  OTHER=0
  if changes_brains "$CONFIG"; then OTHER=1; note_other /; fi
  store=$(sign_in_store); last="$store"
  [ ! -f "$DIR/.store" ] || last=$(cat "$DIR/.store" 2>/dev/null)
  [ "$last" = "$store" ] || note_other /
  [ -f "$DIR/.store" ] && [ "$last" = "$store" ] || ! private_dir ||
    ( umask 077; printf '%s' "$store" >"$DIR/.store.$$" && mv -f "$DIR/.store.$$" "$DIR/.store" ) 2>/dev/null
}

# True when a process has its own profile or server settings. In the line that ps shows, the
# prompt looks the same as an option, so such a line is looked at again argument by argument.
own_settings() {  # pid
  local arg last read_args
  ps -ww -o args= -p "$1" 2>/dev/null | grep -qE -e 'mcp_servers|mcp_oauth|--profile|[[:space:]]-p' || return 1
  read_args=no; last=""
  while IFS= read -r -d '' arg; do
    if [ "$read_args" = "no" ]; then read_args=yes; continue; fi   # the program itself
    case "$last" in -c|--config) case "$arg" in *mcp_servers*|*mcp_oauth*) return 0 ;; esac ;; esac
    case "$arg" in
      --) return 1 ;;
      -p*|--profile|--profile=*) return 0 ;;
      -c*mcp_servers*|-c*mcp_oauth*|--config=*mcp_servers*|--config=*mcp_oauth*) return 0 ;;
    esac
    last="$arg"
  done < <(process_args "$1")
  [ "$read_args" = "no" ]   # when they cannot be read, the option can be real
}

process_args() {  # pid; each argument ends with a NUL
  if [ -r "/proc/$1/cmdline" ]; then cat "/proc/$1/cmdline"; return; fi
  # macOS: sysctl KERN_PROCARGS2 gives the count, the path of the program and the arguments.
  perl -e 'my $b = "\0" x 1048576; my $n = pack("Q", length $b);
    syscall(202, pack("i3", 1, 49, $ARGV[0]), 3, $b, $n, 0, 0) == 0 or exit 1;
    my ($count, $rest) = unpack("i a*", substr($b, 0, unpack("Q", $n)));
    $rest =~ s/^[^\0]*\0+//;
    print map { "$_\0" } (split /\0/, $rest, $count + 1)[0 .. $count - 1]' "$1" 2>/dev/null
}

# The Codex process that runs this hook. Sets CODEX_SECONDS, its age, and CODEX_BIN, which is
# empty when there is no program to send with.
find_codex() {
  local pid n line time name
  pid="$PPID"; n=0
  while [ "$n" -lt 8 ] && [ "${pid:-0}" -gt 1 ]; do
    line=$(ps -o ppid=,etime=,comm= -p "$pid" 2>/dev/null) || return 1
    read -r ppid time name <<<"$line"
    case "${name##*/}" in
      codex|codex-*)
        # Such a process can use another sign-in than the one that a new process finds.
        ! own_settings "$pid" || return 1
        CODEX_SECONDS=$(printf '%s' "$time" | awk -F'[-:]' '{ s = $NF + 60 * $(NF-1); if (NF > 2) s += 3600 * $(NF-2); if (NF > 3) s += 86400 * $1; print s }')
        CODEX_BIN=$(readlink "/proc/$pid/exe" 2>/dev/null)
        CODEX_BIN="${CODEX_BIN% (deleted)}"   # an upgrade replaced the file
        [ -n "$CODEX_BIN" ] || CODEX_BIN="$name"
        case "$CODEX_BIN" in /*) ;; *) CODEX_BIN="" ;; esac
        [ -x "$CODEX_BIN" ] || CODEX_BIN=$(command -v codex)
        [ -n "$CODEX_SECONDS" ]
        return ;;
    esac
    pid="$ppid"; n=$((n + 1))
  done
  return 1
}

private_dir() {
  ( umask 077; mkdir -p "$DIR" ) 2>/dev/null
  [ -d "$DIR" ] && [ ! -L "$DIR" ] && [ -O "$DIR" ]
}

record() {  # hook input; the text stays out of every argument list
  local role fields turn session cwd file len sha ms since
  fields=$(printf '%s' "$1" | jq -r "$_UNSENT_NORM"'
    (if .hook_event_name == "UserPromptSubmit" then ["user", .prompt] else ["assistant", .last_assistant_message] end) as [$role, $text]
    | select(.agent_id == null and ($text | type) == "string" and ($text | norm | length) > 0)
    | [.turn_id, .session_id, .cwd, .transcript_path] | select(all(.[]; type == "string" and test("^[^\\t\\n\\r]+$")))
    | . + [$role, ($text | norm | length), (now * 1000 | floor)] | @tsv' 2>/dev/null)
  [ -n "$fields" ] || return 1
  IFS=$'\t' read -r turn session cwd file role len ms <<<"$fields"
  case "$turn$session" in *[!A-Za-z0-9-]*) return 1 ;; esac
  case "$cwd" in /*) ;; *) return 1 ;; esac
  since=$((ms / 1000 - CODEX_SECONDS))
  [ "$OTHER" = "0" ] && ! project_changes_brains "$cwd" && ! was_other "$since" "$cwd" || return 1
  sha=$(printf '%s' "$1" | jq -j "$_UNSENT_NORM"'(if .hook_event_name == "UserPromptSubmit" then .prompt else .last_assistant_message end) | norm' 2>/dev/null | _unsent_sha)
  [ -n "$sha" ] && private_dir || return 1
  ( umask 077
    write_record "$DIR/0-$ms-$$" "$turn" "$session" "$role" "$sha" "$len" \
      "$((ms / 1000))" "$since" "$(sign_in_store)" - "$cwd" "$file" ) 2>/dev/null
}

write_record() {  # path, fields
  local to
  to="$1"; shift
  ( umask 077; IFS=$'\t'; printf '%s\n' "$*" >"$DIR/.new.$$" && mv -f "$DIR/.new.$$" "$to" ) 2>/dev/null
}

# The id that the server gets. It keeps the id with the turn, so the hash is of the text
# without its secrets, with the random key of this computer. The text itself is sent as it is: the server filters it in the same
# way as the one from the first request, so it finds that one.
sent_id() {  # turn id, role; the text as a JSON string on stdin
  local text sha
  text=$(jq -L "$HOOK_DIR/lib" -j "include \"brains-secrets\"; $_UNSENT_NORM remove_secrets | norm" 2>/dev/null) &&
    [ -n "$text" ] && sha=$(printf '%s' "$text" | _unsent_id_hash "$STATE") && printf '%s:%s:%s' "$1" "$2" "$sha"
}

# The time decides, and not a clock slot: two hooks on both sides of a slot's end would
# both send.
send_allowed() {
  local now last
  now=$(date +%s); last=$(cat "$DIR/.run" 2>/dev/null)
  case "$last" in ''|*[!0-9]*) return 0 ;; esac
  [ "$last" -gt "$now" ] || [ $((now - last)) -ge "$SLOT_SECONDS" ]   # later than now: the clock was set back
}

# Sets AT to the time in the name of a record. No subshell, because there can be hundreds of records.
record_time() {  # record
  [ -f "$1" ] || return 1
  AT="${1##*/}"; AT="${AT#*-}"; AT="${AT%%-*}"
  case "$AT" in *[!0-9]*) return 1 ;; esac
  AT=$((AT / 1000))
}

# Its own step, because a hook that cannot send must drop old records too.
drop_old_records() {
  local now f
  now=$(date +%s)
  for f in "$DIR"/[0-9]-[0-9]*; do
    record_time "$f" || continue
    [ "$AT" -ge $((now - KEEP_DAYS * 86400)) ] || rm -f "$f"
  done
}

# True when a record is old enough and the last send started long enough ago.
send_due() {
  local now f due
  now=$(date +%s); due=1
  for f in "$DIR"/[0-9]-[0-9]*; do
    record_time "$f" || continue
    if [ "$AT" -le $((now - MIN_AGE)) ]; then due=0; break; fi
  done
  [ "$due" -eq 0 ] && send_allowed || return 1
  find "$DIR" -maxdepth 1 \( -name '.pipes.*' -o -name '.new.*' -o -name '.other.*' -o -name '.store.*' -o -name '.run.*' \) -mmin +10 -exec rm -rf {} + 2>/dev/null
  return 0
}

# ----------------------------------------------------------------- the sender
# One send at a time, also after a sleep of the computer during one. The lock has the pid of
# the background shell; one whose process is gone is replaced.
lock_send() {
  local n
  # shellcheck source=lib/brains-credential.sh
  . "$HOOK_DIR/lib/brains-credential.sh" || return 1   # only for _brains_make_once
  _unsent_pid=$(exec sh -c 'echo "$PPID"')
  [ -n "$_unsent_pid" ] || return 1
  for n in 1 2 3; do
    if _brains_make_once "$DIR/.lock" "$_unsent_pid"; then return 0; fi
    _unsent_abandoned "$DIR/.lock" || return 1
    _unsent_break "$DIR/.lock"
  done
  return 1
}
unlock_send() { [ "$(_unsent_holder "$DIR/.lock")" != "$_unsent_pid" ] || rm -f "$DIR/.lock"; }

# Sets TEXT to the turn's text from the Codex session file. The lines of one turn start
# at the first one with its id and end where the next turn starts.
read_text() {  # turn id, role, hash, length, transcript
  local from line
  TEXT=""
  [ -f "$5" ] && [ -r "$5" ] || return 1
  from=$(env LC_ALL=C grep -n -F -m 1 -- "$1" "$5" 2>/dev/null | cut -d: -f1)
  [ -n "$from" ] || return 1
  while IFS= read -r line; do
    [ "$(printf '%s' "$line" | jq -j "$_UNSENT_NORM norm" 2>/dev/null | _unsent_sha)" = "$3" ] || continue
    TEXT="$line"   # still a JSON string
    return 0
  done < <(tail -n "+$from" "$5" 2>/dev/null |
    env LC_ALL=C awk '/"type":"task_started"/ && ++n > 1 { exit } /"(message|item_completed|user_message|agent_message|task_complete)"/' |
    jq -Rc --arg role "$2" --argjson len "$4" "$_UNSENT_NORM"'
      fromjson? | .payload? | objects
      | if .type == "message" and .role == $role then [.content[]? | .text? | strings]
        elif .type == "item_completed" and .item.type == (if $role == "user" then "UserMessage" else "AgentMessage" end)
          then [.item.content[]? | .text? | strings]
        elif .type == (if $role == "user" then "user_message" else "agent_message" end) then [.message | strings]
        elif .type == "task_complete" and $role == "assistant" then [.last_agent_message | strings]
        else empty end
      | (join(""), (select(length > 1) | join("\n"), .[]))
      | select((norm | length) == $len)' 2>/dev/null)
  return 1
}

# Codex reports its connection to brains between its answers. Sets CONNECTION.
CONNECTION=""
see_connection() {  # line
  local status
  case "$1" in *'"mcpServer/startupStatus/updated"'*) ;; *) return 0 ;; esac
  status=$(printf '%s' "$1" | jq -r '.params | select(.name == "brains") | .status' 2>/dev/null)
  [ -z "$status" ] || CONNECTION="$status"
}

# One request to the app-server. The parameters come on stdin and not through a pipe
# into this function, which would be a subshell. Sets ANSWER.
CALL_ID=0
call() {  # method; params on stdin
  local line until
  CALL_ID=$((CALL_ID + 1)); ANSWER=""
  jq -c --arg m "$1" --argjson id "$CALL_ID" '{id: $id, method: $m, params: .}' >&3 2>/dev/null || return 1
  until=$((SECONDS + CALL_SECONDS))
  while [ "$SECONDS" -lt "$until" ]; do
    IFS= read -r -t "$CALL_SECONDS" line <&4 || return 1
    see_connection "$line"
    case "$line" in *'"id":'"$CALL_ID"[,}]*) ;; *) continue ;; esac
    [ "$(printf '%s' "$line" | jq -r '.id // empty' 2>/dev/null)" = "$CALL_ID" ] || continue
    ANSWER="$line"
    return 0
  done
  return 1
}

# True when Codex is connected to brains. Without the connection the first call waits for it,
# and the turn in it looks later than it is by that time, so the server does not find its
# first copy and stores the turn twice.
wait_for_brains() {
  local line until
  until=$((SECONDS + CONNECT_SECONDS))
  while :; do
    case "$CONNECTION" in ''|starting) ;; ready) return 0 ;; *) return 1 ;; esac
    [ "$SECONDS" -lt "$until" ] && IFS= read -r -t "$CONNECT_SECONDS" line <&4 || return 1
    see_connection "$line"
  done
}

# Sets BRAINS_AT to a hash of the brains settings that Codex uses in a folder. ANSWER
# keeps the whole config.
brains_at() {  # folder
  local settings
  BRAINS_AT=""
  call config/read < <(printf '%s' "$1" | jq -Rsc '{cwd: .}') || return 1
  settings=$(printf '%s' "$ANSWER" | jq -ce --arg me "$PLUGIN" '.result.config | objects
    | [.mcp_servers.brains, .plugins[$me], .mcp_oauth_credentials_store]
    | del(.[0].tools?, .[1].mcp_servers?.brains?.tools?)' 2>/dev/null)
  [ -n "$settings" ] || return 1   # Codex cannot read the settings now
  BRAINS_AT=$(printf '%s' "$settings" | _unsent_sha)
  [ -n "$BRAINS_AT" ]
}

# Compares the brains settings of a turn with the sender's, and asks once for each folder.
# Returns 1 when they differ or the folder is gone, and 2 when Codex does not answer.
own_brains() {  # folder of the turn, transcript
  local dir start
  start=$(head -n 1 "$2" 2>/dev/null | jq -r 'select(.type == "session_meta") | .payload.cwd // empty' 2>/dev/null)
  for dir in "$1" "${start:-$1}"; do
    case "$KNOWN_SAME" in *"|$dir|"*) continue ;; esac
    [ -d "$dir" ] || return 1
    brains_at "$dir" || return 2
    [ "$BRAINS_AT" = "$MY_BRAINS" ] || return 1
    KNOWN_SAME="$KNOWN_SAME|$dir|"
  done
}

send_all() {  # directory for the pipes
  local params f files i left failed streak sent refused other skip next result
  KNOWN_SAME=""
  mkfifo "$1/in" "$1/out" 2>/dev/null || return 1
  # In /, so that no project's settings apply.
  ( cd / && exec "$CODEX_BIN" app-server <"$1/in" >"$1/out" 2>/dev/null ) &
  APP_PID=$!
  # A write to a process that hangs has no time limit of its own.
  ( n=$((RUN_SECONDS + CALL_SECONDS))
    while [ "$n" -gt 0 ] && kill -0 "$APP_PID"; do sleep 1; n=$((n - 1)); done
    kill "$APP_PID" ) >/dev/null 2>&1 &
  exec 3>"$1/in" 4<"$1/out"

  call initialize < <(printf '{"clientInfo":{"name":"brains_plugin","title":"brains","version":"1"}}') || return 1
  printf '{"method":"initialized"}\n' >&3 2>/dev/null
  call hooks/list < <(printf '{"cwds":["/"]}') || return 1
  case "$(printf '%s' "$ANSWER" | jq -r --arg k "$PLUGIN:$CAPTURE_KEY" '
      .result.data[0] | (.errors // [] | length) as $errors | [.hooks[] | select(.key == $k + ":user_prompt_submit:0:0" or .key == $k + ":stop:0:0")]
      | if length == 2 and all(.[]; .enabled and (.trustStatus == "trusted" or .trustStatus == "managed")) then "on"
        elif $errors > 0 then "unknown" else "off" end' 2>/dev/null)" in
    on) ;;
    off) rm -f "$DIR"/[0-9]-[0-9]*; log "capture is off: the unsent turns were deleted"; return 0 ;;
    *) return 1 ;;
  esac
  # A thread that starts no other MCP server and no other plugin of the user. Codex gives
  # its own reading of the config, which can hold secrets: only the names are kept. With
  # a sandbox that can write, older Codex versions save "/" as a trusted project.
  brains_at / || return 1
  MY_BRAINS="$BRAINS_AT"
  params=$(printf '%s' "$ANSWER" | jq -c --arg me "$PLUGIN" '.result.config | objects
    | def off(keep): (. // {}) | with_entries(select(.key != keep) | .value = {enabled: false});
      {cwd: "/", ephemeral: true, sandbox: "read-only", config: {
        mcp_servers: (.mcp_servers | off("brains")), plugins: (.plugins | off($me)), features: {apps: false}}}' 2>/dev/null)
  ANSWER=""
  [ -n "$params" ] || return 1
  call thread/start < <(printf '%s' "$params") || return 1
  THREAD=$(printf '%s' "$ANSWER" | jq -r '.result.thread.id // empty' 2>/dev/null)
  [ -n "$THREAD" ] || return 1
  # Again, because the settings can have changed before Codex read them.
  if changes_brains "$CONFIG"; then log "not sent: the settings changed the brains server"; return 0; fi

  wait_for_brains || return 1
  sent=0; refused=0; other=0; streak=0; failed=""
  # After a run in which nothing was stored, the first turn is a probe. When it fails
  # again, go on with the turn that the last run did not reach.
  files=("$DIR"/[0-9]-[0-9]*); left=${#files[@]}
  next=$(cat "$DIR/.skip" 2>/dev/null); rm -f "$DIR/.skip"
  skip=0; i=0
  while [ "$i" -lt "$left" ]; do [ "${files[$i]##*/}" != "$next" ] || skip="$i"; i=$((i + 1)); done
  i=0
  while [ "$left" -gt 0 ] && [ "$SECONDS" -lt "$RUN_SECONDS" ] && [ "$streak" -lt 5 ]; do
    f="${files[$i]}"
    try_turn "$f"; result="$?"
    case "$result" in
      0) rm -f "$f"; sent=$((sent + 1)); streak=0 ;;
      1) rm -f "$f"; refused=$((refused + 1)); streak=0 ;;
      2) rm -f "$f"; other=$((other + 1)) ;;
      3|5) [ "$result" = "5" ] || failed="$failed ${f##*/}"; streak=$((streak + 1))
         [ "$i" -gt 0 ] || [ "$skip" -le 1 ] ||
           files=("$f" "${files[@]:$skip}" "${files[@]:1:$((skip - 1))}") ;;
      6) retry_later "${f##*/}" ;;   # says nothing about the server, so it always costs a try
      *) ;;   # too young
    esac
    i=$((i + 1)); left=$((left - 1))
  done
  # A turn that fails while others are stored goes behind them, and in the end it goes.
  # When nothing was stored, the server can be away, and that costs no try.
  if [ $((sent + refused)) -gt 0 ]; then
    for f in $failed; do retry_later "$f"; done   # names have no spaces
  elif [ "$left" -gt 0 ]; then
    ( umask 077; printf '%s' "${files[$i]##*/}" >"$DIR/.skip" ) 2>/dev/null
  fi
  set -- "$DIR"/[0-9]-[0-9]*; [ -f "$1" ] || shift
  log "sent again: $sent confirmed, $refused refused by the server, $other from a folder that is gone or has other settings, $# left"
}

# 0 stored, 1 refused by the server, 2 not a turn of this sign-in or not readable,
# 3 failed, 4 too young, 5 its settings cannot be read or its record not be written, which
# costs no try,
# 6 its text is not in the session file, or the secret filter failed.
try_turn() {  # record; uses THREAD
  local turn session role sha len at since store id cwd file now
  [ -f "$1" ] && [ ! -L "$1" ] || return 4
  IFS=$'\t' read -r turn session role sha len at since store id cwd file <"$1"
  now=$(date +%s)
  case "$at$since$len" in ''|*[!0-9]*) return 2 ;; esac
  [ "$at" -le $((now - MIN_AGE)) ] || return 4
  [ "$store" = "$(sign_in_store)" ] || return 2
  own_brains "$cwd" "$file"
  case "$?" in 1) return 2 ;; 2) return 5 ;; esac
  read_text "$turn" "$role" "$sha" "$len" "$file" || return 6
  case "${id##*:}" in k*) ;; *)
    # Written down before the first send: a later version of the filter could give another
    # id, and a turn that is stored would be stored again. A hash without the key ("k") is of
    # an earlier version and is not sent.
    id=$(printf '%s' "$TEXT" | sent_id "$turn" "$role") || return 6
    [ -f "$1" ] || return 4   # deleted since: capture was turned off
    write_record "$1" "$turn" "$session" "$role" "$sha" "$len" "$at" "$since" "$store" "$id" "$cwd" "$file" || return 5 ;;
  esac
  now=$(date +%s)   # the server finds the first copy by the time of the turn
  call mcpServer/tool/call < <(printf '%s' "$TEXT" | jq -c --arg t "$THREAD" --arg s "$session" --arg r "$role" --arg id "$id" \
    --argjson age "$((now - at))" --argjson client "$((now - since + MARGIN_SECONDS))" \
    '{threadId: $t, server: "brains", tool: "ingest_chat_turn", arguments:
      {session_id: $s, role: $r, content: ., client: "codex", turn_id: $id, age_seconds: $age, client_age_seconds: $client}}' 2>/dev/null) || return 3
  # An empty answer is a refusal too: this token may not save turns.
  case "$(printf '%s' "$ANSWER" | jq -r 'select(.result.isError != true) | .result.content[0].text
      | if . == "" then false else fromjson | .stored end' 2>/dev/null)" in
    true) return 0 ;;
    false) return 1 ;;
  esac
  return 3
}

retry_later() {  # record name
  if [ "${1%%-*}" -ge "$MAX_TRIES" ]; then rm -f "$DIR/$1"; log "dropped a turn after $MAX_TRIES tries"
  else mv -f "$DIR/$1" "$DIR/$((${1%%-*} + 1))-${1#*-}" 2>/dev/null; fi
}

send_in_background() {
  local tmp
  trap '' PIPE HUP
  APP_PID=""
  lock_send || return 0
  # Again, because another hook can have sent since this one looked.
  if ! send_allowed || ! ( umask 077; date +%s >"$DIR/.run.$$" && mv -f "$DIR/.run.$$" "$DIR/.run" ) 2>/dev/null ||
     ! tmp=$(umask 077; mktemp -d "$DIR/.pipes.XXXXXX"); then unlock_send; return 0; fi
  SECONDS=0
  send_all "$tmp" || log "codex app-server did not answer or did not reach brains: the unsent turns stay"
  exec 3>&- 4<&-
  [ -z "$APP_PID" ] || { sleep 1; kill "$APP_PID"; } 2>/dev/null
  unlock_send
  rm -rf "$tmp"
}

INPUT=$(cat)
PLUGIN=$(plugin_id)
if ! capture_on "$PLUGIN"; then
  [ -L "$DIR" ] || rm -f "$DIR"/[0-9]-[0-9]*
  exit 0
fi
see_settings
if [ "${1:-}" = "start" ]; then
  cwd=$(printf '%s' "$INPUT" | jq -r '.cwd // empty' 2>/dev/null)
  case "$cwd" in /*) project_changes_brains "$cwd" ;; esac
  exit 0
fi
if find_codex; then record "$INPUT"; else CODEX_BIN=""; fi
private_dir || exit 0
drop_old_records
if [ "$OTHER" = "0" ] && [ -n "$CODEX_BIN" ] && send_due; then
  # Its own process group: Codex stops the group of a hook when the hook ends.
  # On a busy Mac, bash 3.2 can print an error about that group. `exec`, because the
  # sender would inherit bash's saved copy of stderr from `{ } 2>`, and Codex would wait.
  exec 2>/dev/null
  set -m
  ( send_in_background ) </dev/null >/dev/null 2>&1 &
  set +m
fi
exit 0
