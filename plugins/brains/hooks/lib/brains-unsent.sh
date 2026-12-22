#!/usr/bin/env bash
# brains plugin — turns the server has not confirmed yet. Sourced by
# brains-turn.sh after lib/brains-credential.sh; uses its log(), capture_log(),
# ingest_once(), ingest_payload() and ingest_renew().
#
# Each turn is recorded here BEFORE its request goes out, and the record is
# removed when the server confirms it. The next hook sends what is left, oldest
# first, with the text read again from the client's transcript file.
#
#   unsent/acct/<sign-in>            the account key the server gave that sign-in
#   unsent/s/<session>/transcript    where the client keeps this conversation
#   unsent/s/<session>/<ms>-<role>   one turn: id, role, hash, time, sign-in, tries
#
# FOUR INVARIANTS:
#
#   U1. No chat text and no token is written here. The hash finds the turn in the
#       transcript; <sign-in> is a one-way fingerprint. Directories are 700 and
#       files are 600.
#   U2. Only a turn whose own hook ran with a sign-in is recorded. A turn made
#       while capture was off has no record, so it is never sent later.
#   U3. A record is sent only with the sign-in it was made with, or with one the
#       server says belongs to the same account. Unknown means not sent.
#   U4. One sender per session, in order. The server that knows no turn ids can
#       recognise a repeated turn only while it is the last one it stored.

UNSENT_RUN_SECONDS=45     # no new request after this; the next hook goes on
UNSENT_LOCK_TRIES=120     # quarter seconds a hook's own background part waits
UNSENT_REFUSED_TRIES=3    # a 4xx answer to the turn itself
UNSENT_SKIP_TRIES=5       # any other failure: let the turn after it try
UNSENT_DROP_TRIES=10      # ...and drop it once a later turn is stored

_unsent_fp=""
_unsent_renewed_from=""
_unsent_no_accounts=0
_unsent_locked=""
_unsent_stop_at=0

unsent_dir() { printf '%s/unsent' "$(brains_state_dir)"; }

# The sign-in in use, as a fingerprint. The token goes from the curl config
# straight into the hash, so it is never in a variable (I1).
unsent_fingerprint() {
  { cat "$BRAINS_CRED_CONFIG"; printf '%s' "$BRAINS_URL_INGEST"; } 2>/dev/null |
    shasum -a 256 2>/dev/null | cut -c1-16
}

_unsent_hash() { printf '%s' "$1" | shasum -a 256 2>/dev/null | cut -c1-16; }

# Record one turn. Echoes the record's path, or nothing when the turn cannot be
# found again later (a client that names no prompt id); it is then sent once.
unsent_add() {  # session, prompt id, transcript, role, content
  local dir stamp ms ts fp sha name
  case "$1" in ''|.*|*[!A-Za-z0-9._-]*) return 1 ;; esac
  case "$2" in ''|*[!A-Za-z0-9-]*) return 1 ;; esac
  [ -n "$3" ] || return 1
  fp=$(unsent_fingerprint)
  sha=$(_unsent_hash "$5")
  stamp=$(jq -nr 'now | "\(. * 1000 | floor) \(floor | todate)"' 2>/dev/null)
  ms="${stamp%% *}"; ts="${stamp#* }"
  [ -n "$fp" ] && [ -n "$sha" ] || return 1
  case "$ms" in ''|*[!0-9]*) return 1 ;; esac
  dir="$(unsent_dir)/s/$1"
  name="$ms-$4"
  ( umask 077
    mkdir -p "$dir" &&
      printf '%s\n' "$3" >"$dir/.transcript.$$" && mv -f "$dir/.transcript.$$" "$dir/transcript" &&
      _unsent_write "$dir/$name" "$2:$4:$sha" "$4" "$sha" "$ts" "$fp" 0 ) 2>/dev/null || return 1
  printf '%s/%s' "$dir" "$name"
}

_unsent_write() {  # path, id, role, hash, time, sign-in, tries
  local tmp
  tmp="${1%/*}/.${1##*/}.$$"
  ( umask 077; printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$2" "$3" "$4" "$5" "$6" "$7" >"$tmp" ) 2>/dev/null &&
    mv -f "$tmp" "$1" 2>/dev/null
}

# ------------------------------------------------------------------- the lock
# Holds the pid of the background subshell, not $$: that is the hook, which has
# already exited. A holder that was killed is replaced at once; the age limit is
# for one that died before it wrote its pid, and is longer than any run.
_unsent_lock() {  # session directory, tries
  local d n pid
  d="$1/.lock"; n="$2"
  while [ "$n" -gt 0 ]; do
    if ( umask 077; mkdir "$d" ) 2>/dev/null; then
      pid=$(exec sh -c 'echo "$PPID"')
      printf '%s\n' "$pid" >"$d/pid" 2>/dev/null
      _unsent_locked="$d"
      return 0
    fi
    pid=""
    [ -f "$d/pid" ] && read -r pid <"$d/pid" 2>/dev/null
    if { [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; } ||
       [ -n "$(find "$d" -maxdepth 0 -mmin +4 2>/dev/null)" ]; then
      rm -f "$d/pid" 2>/dev/null; rmdir "$d" 2>/dev/null
    else
      [ "$n" -gt 1 ] && sleep 0.25
    fi
    n=$((n - 1))
  done
  return 1
}
unsent_unlock() {
  [ -n "$_unsent_locked" ] || return 0
  rm -f "$_unsent_locked/pid" 2>/dev/null; rmdir "$_unsent_locked" 2>/dev/null
  _unsent_locked=""
  return 0
}

# ---------------------------------------------------------------- the account
_unsent_account_of() {  # sign-in
  local a
  a=""
  [ -f "$(unsent_dir)/acct/$1" ] && read -r a <"$(unsent_dir)/acct/$1" 2>/dev/null
  printf '%s' "$a"
}

# The last answer named the account of the sign-in in use; keep it. A sign-in
# renewed during this run is the same one, so it gets the same account.
_unsent_learn_account() {
  local a fp
  a=$(printf '%s' "$BRAINS_HTTP_BODY" | jq -r '.account // empty' 2>/dev/null)
  case "$a" in ''|*[!0-9a-f]*) return 1 ;; esac
  for fp in "$_unsent_fp" "$_unsent_renewed_from"; do
    [ -n "$fp" ] && [ ! -f "$(unsent_dir)/acct/$fp" ] || continue
    ( umask 077; mkdir -p "$(unsent_dir)/acct" && printf '%s\n' "$a" >"$(unsent_dir)/acct/$fp" ) 2>/dev/null
  done
  return 0
}

# U3. 0: same account. 1: another one, or not known. 2: could not ask now.
_unsent_same_account() {  # sign-in of the record
  local theirs ours
  [ "$1" = "$_unsent_fp" ] && return 0
  [ -n "$_unsent_renewed_from" ] && [ "$1" = "$_unsent_renewed_from" ] && return 0
  theirs=$(_unsent_account_of "$1")
  [ -n "$theirs" ] || return 1
  ours=$(_unsent_account_of "$_unsent_fp")
  if [ -z "$ours" ]; then
    [ "$_unsent_no_accounts" = "1" ] && return 1
    ingest_once '{"probe":true}'
    case "$_outcome" in
      ok) _unsent_learn_account; ours=$(_unsent_account_of "$_unsent_fp") ;;
      error)
        # A server without account keys refuses the probe as an incomplete turn.
        case "${BRAINS_HTTP_CODE:-}" in 400) _unsent_no_accounts=1; return 1 ;; esac
        return 2 ;;
      *) return 2 ;;
    esac
  fi
  [ -n "$ours" ] && [ "$theirs" = "$ours" ]
}

# ------------------------------------------------------------------- the text
# Sets _unsent_text from the transcript. The reader takes one line at a time and
# skips any that is not whole JSON, so a half-written line costs only itself.
_unsent_read_text() {  # session directory, id, role, hash
  local file prompt from line first
  _unsent_text=""; first=""
  file=""; read -r file <"$1/transcript" 2>/dev/null
  [ -f "$file" ] || return 1
  prompt="${2%%:*}"
  from=$(LC_ALL=C grep -n -F -m 1 -- "$prompt" "$file" 2>/dev/null | cut -d: -f1)
  [ -n "$from" ] || return 1
  while IFS= read -r line; do
    _unsent_text=$(printf '%s' "$line" | jq -j . 2>/dev/null)
    [ "$(_unsent_hash "$_unsent_text")" = "$4" ] && return 0
    [ -n "$first" ] || first="$_unsent_text"
  done < <(_unsent_candidates "$file" "$from" "$prompt" "$3")
  # The client can store a prompt in another form than the hook was given. The
  # prompt id still names that one row. A reply has no such id: no match, no send.
  _unsent_text=""
  [ "$3" = "user" ] && _unsent_text="$first"
  [ -n "$_unsent_text" ]
}

# One JSON string per line: each text that could be the turn, most likely first.
_unsent_candidates() {  # transcript, first line, prompt id, role
  if [ "$4" = "user" ]; then
    tail -n "+$2" "$1" 2>/dev/null | LC_ALL=C grep -F -m 50 -- "$3" | jq -Rc --arg p "$3" '
      fromjson? | select(type == "object" and .type == "user" and .promptId == $p
        and .isMeta != true and .isSidechain != true)
      | .message.content
      | if type == "string" then [.] elif type == "array"
        then [.[] | select(type == "object" and .type == "text") | .text] | [join("\n")] + . else [] end
      | (map(select(test("<command-name>"))
             | (capture("<command-name>(?<n>[^<]*)</command-name>").n) as $n
             | ((capture("<command-args>(?<a>[\\s\\S]*?)</command-args>").a) // "") as $a
             | if $a == "" then $n else $n + " " + $a end)) + .
      | .[] | select(length > 0)' 2>/dev/null
  else
    tail -n "+$2" "$1" 2>/dev/null | LC_ALL=C grep -F '"assistant"' | jq -Rnc '
      reduce (inputs | fromjson? | select(type == "object" and .type == "assistant" and .isSidechain != true)
              | {id: .message.id, t: [.message.content[]? | select(type == "object" and .type == "text") | .text]}
              | select(.t | length > 0)) as $m ([];
        if length > 0 and $m.id != null and .[-1].id == $m.id then .[-1].t += $m.t else . + [$m] end)
      | .[] | .t | (.[], (select(length > 1) | join("\n"), join("\n\n"), join(""))) | select(length > 0)' 2>/dev/null
  fi
}

# ----------------------------------------------------------------- the sender
_unsent_next() {  # session directory, last name handled; sets _unsent_file
  local f n
  _unsent_file=""
  for f in "$1"/[0-9]*; do
    [ -f "$f" ] || continue
    n="${f##*/}"
    [ -n "$2" ] && ! [[ "$n" > "$2" ]] && continue
    _unsent_file="$f"
    return 0
  done
  return 1
}

# Returns 1 when the run has to stop: out of time, or the server is not taking
# turns now.
_unsent_session() {  # session directory, own record, own text
  local dir own content last prev f id role sha ts fp tries payload suspect suspect_tries
  dir="$1"; own="$2"; content="$3"; last=""; suspect=""; suspect_tries=0
  while _unsent_next "$dir" "$last"; do
    [ "$SECONDS" -lt "$_unsent_stop_at" ] || return 1
    f="$_unsent_file"; prev="$last"; last="${f##*/}"
    id=""; role=""; sha=""; ts=""; fp=""; tries=""
    IFS=$'\t' read -r id role sha ts fp tries <"$f" 2>/dev/null
    case "$tries" in ''|*[!0-9]*) rm -f "$f" 2>/dev/null; continue ;; esac

    _unsent_same_account "$fp"
    case "$?" in
      0) ;;
      1) continue ;;
      *)
        if [ "$_outcome" = "expired" ] && ingest_renew; then last="$prev"; continue; fi
        capture_log "$role" "$_outcome"
        return 1 ;;
    esac

    if [ "$f" = "$own" ]; then
      _unsent_text="$content"
    elif ! _unsent_read_text "$dir" "$id" "$role" "$sha"; then
      # The client may not have written the row yet, and then the turn's own hook
      # is waiting to send it.
      [ -n "$(find "$f" -mmin +1 2>/dev/null)" ] || return 1
      log "capture $role: dropped, not in the transcript"
      rm -f "$f" 2>/dev/null
      continue
    fi

    payload=$(printf '%s' "$_unsent_text" | ingest_payload "${dir##*/}" "$role" "$id" "$ts")
    ingest_once "$payload"
    if [ "$_outcome" = "expired" ]; then
      if ingest_renew; then last="$prev"; continue; fi
      capture_log "$role" expired
      return 1
    fi

    case "$_outcome" in
      ok)
        rm -f "$f" 2>/dev/null
        _unsent_learn_account
        if [ "$_ingest_renewed" = "1" ]; then
          log "capture $role: ok after renewal status=${BRAINS_HTTP_CODE:-none} source=$BRAINS_CRED_SOURCE"
        elif [ "$tries" -gt 0 ]; then
          log "capture $role: ok after $tries failed status=${BRAINS_HTTP_CODE:-none} source=$BRAINS_CRED_SOURCE"
        else
          capture_log "$role" ok
        fi
        if [ -n "$suspect" ] && [ "$suspect_tries" -ge "$UNSENT_DROP_TRIES" ]; then
          log "capture: dropped a turn after $suspect_tries failed, a later one was stored"
          rm -f "$suspect" 2>/dev/null
        fi
        suspect="" ;;
      unreachable|error)
        capture_log "$role" "$_outcome"
        case "${BRAINS_HTTP_CODE:-}" in 408|425|429) return 1 ;; esac
        tries=$((tries + 1))
        _unsent_write "$f" "$id" "$role" "$sha" "$ts" "$fp" "$tries"
        case "${BRAINS_HTTP_CODE:-}" in
          404) ;;
          4??)
            [ "$tries" -ge "$UNSENT_REFUSED_TRIES" ] || return 1
            log "capture $role: dropped after $tries refusals status=$BRAINS_HTTP_CODE"
            rm -f "$f" 2>/dev/null
            continue ;;
        esac
        # One turn the server can never store must not hold back all others.
        [ "$tries" -ge "$UNSENT_SKIP_TRIES" ] && [ -z "$suspect" ] || return 1
        suspect="$f"; suspect_tries="$tries" ;;
      *)
        capture_log "$role" "$_outcome"
        return 1 ;;
    esac
  done
  return 0
}

# Send this session's records, then those that other sessions left behind: a
# session closed while the server was away has no later hook of its own.
unsent_send() {  # own record, own text
  local dir d
  dir="${1%/*}"
  _unsent_fp=$(unsent_fingerprint)
  _unsent_stop_at=$((SECONDS + UNSENT_RUN_SECONDS))
  _unsent_lock "$dir" "$UNSENT_LOCK_TRIES" || return 0
  _unsent_session "$dir" "$1" "$2" || return 0
  unsent_unlock
  for d in "$(unsent_dir)/s"/*; do
    [ "$d" != "$dir" ] && _unsent_next "$d" "" || continue
    _unsent_lock "$d" 1 || continue
    _unsent_session "$d" "" "" || return 0
    unsent_unlock
  done
  return 0
}

# A turn the server did not take for a week is given up.
unsent_prune() {
  local root
  root=$(unsent_dir)
  [ -d "$root" ] || return 0
  find "$root" -type f -mtime +7 -delete 2>/dev/null
  find "$root" -mindepth 2 -type d -empty -mtime +7 -delete 2>/dev/null
  return 0
}
