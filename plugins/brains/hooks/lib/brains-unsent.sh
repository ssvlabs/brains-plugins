#!/usr/bin/env bash
# brains plugin — turns the server has not confirmed yet. Sourced by
# brains-turn.sh after lib/brains-credential.sh; uses its log(), capture_log(),
# ingest_once(), ingest_payload(), ingest_renew() and HOOK_DIR.
#
# Each turn is recorded here BEFORE its request goes out, and the record is
# removed when the server confirms it. The next hook sends what is left, oldest
# first, with the text read again from the client's transcript file.
#
#   unsent/acct/<sign-in>            the account key the server gave that sign-in
#                                    ("-" when it gave none); brains-account.sh asks early
#   unsent/.look                     when brains-account.sh looks next after a tool
#   unsent/.look-off                 the last read of the keychain failed: no look after a tool
#   unsent/s/<session>/transcript-<hash>   the full path of the file where the client
#                                    keeps this conversation; more than one when it moved
#   unsent/s/<session>/<ms>-<role>-<pid>
#                                    one turn: id, role, hash, time, sign-in, tries,
#                                    in how many runs only others were stored, length,
#                                    and how often the server refused it
#   turn-id-key                      beside the folder: the random key of the hashes in the
#                                    ids that are sent; it never leaves the computer
#
# FOUR INVARIANTS:
#
#   U1. No chat text and no token is written here, but the path of the transcript is. The
#       hash finds the turn in it; <sign-in> is a one-way fingerprint. Directories
#       are 700 and files are 600.
#   U2. Only a turn whose own hook ran with a sign-in is recorded. A turn made
#       while capture was off has no record, so it is never sent later.
#   U3. A record is sent only with the sign-in it was made with, or with one the
#       server says belongs to the same account. Unknown means not sent, also when
#       the sign-in changed while this hook waited for its renewal.
#   U4. One sender per session, in order. The server that knows no turn ids can
#       recognise a repeated turn only while it is the last one it stored.

UNSENT_RUN_SECONDS=45     # no turn is sent after this; one sent just before can run on
UNSENT_LOCK_TRIES=120     # quarter seconds a hook's own background part waits
UNSENT_REFUSED_TRIES=3    # a 4xx answer to the turn itself
UNSENT_SKIP_TRIES=5       # any other failure: let another turn try after it
UNSENT_DROP_TRIES=10      # dropped when it then failed in this many runs that stored another
UNSENT_KEEP_DAYS=7

_unsent_fp=""
_unsent_no_accounts=0
_unsent_locked=""
_unsent_pid=""
_unsent_read_at=0
_unsent_stop_at=0
_outcome=""

unsent_dir() { printf '%s/unsent' "$(brains_state_dir)"; }

# The sign-in in use, as a fingerprint. The token goes from the curl config
# straight into the hash, so it is never in a variable (I1).
unsent_fingerprint() {
  { cat "$BRAINS_CRED_CONFIG"; printf '%s' "$BRAINS_URL_INGEST"; } 2>/dev/null |
    _unsent_sha
}

# True when the last read was one of the keychain and failed, for example because the user
# said no to its prompt. Then no tool reads it again until another hook could.
unsent_keychain_failed() {
  [ "$BRAINS_CRED_UNREAD$BRAINS_CRED_TRUNCATED" != "00" ] && [ -z "${BRAINS_CLAUDE_CREDENTIALS_FILE:-}" ] &&
    command -v security >/dev/null 2>&1 || return 1
  [ ! -d "$(unsent_dir)" ] || [ -L "$(unsent_dir)" ] || ( umask 077; : >"$(unsent_dir)/.look-off" ) 2>/dev/null
  return 0
}

# Is this still the sign-in of the machine? Asked before each request, because a run can
# last a minute and nothing may be sent after a sign-out. A read is good for two seconds,
# so a turn sent at once reads the keychain only once. The new read is in a subshell that
# forgets the one in use first, because a read removes it.
_unsent_signed_in() {
  local now
  [ $((SECONDS - _unsent_read_at)) -ge 2 ] || return 0
  now=$(
    BRAINS_CRED_CONFIG=""; _brains_cfg_suffix="check.$RANDOM"
    trap 'brains_cred_return "$BRAINS_CRED_CONFIG"' EXIT
    ! brains_resolve_credential "$BASE" >/dev/null 2>&1 || unsent_fingerprint
  )
  _unsent_read_at="$SECONDS"
  if [ "$now" != "$_unsent_fp" ]; then
    # Renewed or replaced: ask now whose the old one was, or nothing ever says it.
    [ -z "$now" ] || _unsent_meet_account
    log "capture: stopped, the sign-in changed or could not be read"
    _unsent_stop_at=0   # for all sessions
    return 1
  fi
}

_unsent_sha() {  # stdin
  if command -v shasum >/dev/null 2>&1; then shasum -a 256; else sha256sum; fi 2>/dev/null | cut -c1-16
}
# A text is compared without the white space around it: the client trims a reply
# before it gives it to the hook, and not in the transcript. The pattern looks for
# the end from the end: `\s+$` takes minutes on a long run of spaces.
_UNSENT_NORM='def norm: if test("\\S") then capture("^\\s*(?<t>[\\s\\S]*\\S)").t else "" end;'

# 0: prints the key. 1: the file cannot be used now, and is left alone. 2: it is missing or not a key.
_unsent_read_key() {  # key file
  local key
  [ -e "$1" ] && [ ! -L "$1" ] || return 2
  [ -f "$1" ] && [ -O "$1" ] || return 1
  chmod 600 "$1" 2>/dev/null
  # A read error is no reason to replace a good key.
  { key=$(cat "$1"); } 2>/dev/null || return 1
  case "$key" in *[!0-9a-f]*) return 2 ;; esac
  [ "${#key}" -eq 64 ] || return 2
  printf '%s' "$key"
}

# The random key of this computer for the hashes in turn ids. It is never sent. A file that is
# not a key is replaced, and any other file stays. The link gives a new key its name only when
# it is whole and no other hook made one.
_unsent_key() {  # data folder
  local f tmp key try
  f="$1/turn-id-key"
  # Left by a hook that was stopped.
  for tmp in "$f".[0-9]*.[0-9]* "$f.repair"; do
    [ ! -f "$tmp" ] || ! _unsent_old "$tmp" || rm -f "$tmp" 2>/dev/null
  done
  for try in 1 2 3 4 5 6 7 8 9 10; do
    if [ ! -e "$f" ] && [ ! -L "$f" ]; then
      tmp="$f.$$.$RANDOM"
      key=$(od -An -N32 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')
      [ "${#key}" -ne 64 ] || ( umask 077; set -C; printf '%s\n' "$key" >"$tmp" && ln "$tmp" "$f" ) 2>/dev/null
      rm -f "$tmp" 2>/dev/null
    fi
    key=$(_unsent_read_key "$f") && { printf '%s' "$key"; return 0; }
    # One hook repairs, and reads again first: another one can have done it. The others wait.
    if [ "$?" -eq 2 ] && ( umask 077; set -C; : >"$f.repair" ) 2>/dev/null; then
      _unsent_read_key "$f" >/dev/null
      [ "$?" -ne 2 ] || rm -f "$f" 2>/dev/null
      rm -f "$f.repair" 2>/dev/null
    else
      sleep 0.25
    fi
  done
  return 1
}

# The hash for a turn id, of a filtered text without white space around it. The filter does
# not know every secret, and without the key the reader of an id could try short texts
# against it. When the key cannot be used, the id gets a value that does not come from the
# text, and the caller keeps it for the next tries. Only a turn that is recorded two times
# can then be stored two times, as when the key was replaced between the two.
_unsent_id_hash() {  # data folder; the text on stdin
  local key sha
  if key=$(_unsent_key "$1"); then
    sha=$({ printf '%s\n' "$key"; cat; } | _unsent_sha)
  else
    log "capture: the key for turn ids cannot be used, this id has a random value" >&2
    cat >/dev/null
    sha=$(printf '%s' "$(date) $$ $RANDOM $RANDOM $RANDOM" | _unsent_sha)
  fi
  [ -n "$sha" ] && printf 'k%s' "$sha"
}

# The id that is sent: the record's id with a hash of the filtered text.
_unsent_sent_id() {  # the record's id, text
  local text sha
  text=$(printf '%s' "$2" | jq -L "$HOOK_DIR/lib" -Rsj "include \"brains-secrets\"; $_UNSENT_NORM remove_secrets | norm" 2>/dev/null) &&
    [ -n "$text" ] && sha=$(printf '%s' "$text" | _unsent_id_hash "$(brains_state_dir)") && printf '%s:%s' "${1%:*}" "$sha"
}

# Record one turn. Echoes the record's path, or nothing when the turn cannot be
# found again later (a client that names no prompt id); it is then sent once.
unsent_add() {  # session, prompt id, transcript, role, content
  local dir stamp ms ts fp sha len name path
  case "$1" in ''|.*|*[!A-Za-z0-9._-]*) return 1 ;; esac
  case "$2" in ''|-*|*[!A-Za-z0-9-]*) return 1 ;; esac
  [ "${#2}" -le 64 ] || return 1
  [ -n "$3" ] || return 1
  fp=$(unsent_fingerprint)
  sha=$(printf '%s' "$5" | jq -Rsj "$_UNSENT_NORM norm" 2>/dev/null | _unsent_sha)
  len=$(printf '%s' "$5" | jq -Rs "$_UNSENT_NORM norm | length" 2>/dev/null)
  path=$(printf '%s' "$3" | _unsent_sha)
  # With milliseconds: the server compares the time with the one of a permanent delete of the chat.
  stamp=$(jq -nr 'now * 1000 | floor | "\(.) \(. / 1000 | floor | todate | rtrimstr("Z")).\(1000 + . % 1000 | tostring[1:])Z"' 2>/dev/null)
  ms="${stamp%% *}"; ts="${stamp#* }"
  [ -n "$fp" ] && [ -n "$sha" ] && [ -n "$path" ] && [ "${len:-0}" -gt 0 ] || return 1
  case "$ms" in ''|*[!0-9]*) return 1 ;; esac
  dir="$(unsent_dir)/s/$1"
  # The account of this sign-in is kept as long as this record can need it.
  touch -c "$(unsent_dir)/acct/$fp" 2>/dev/null
  name="$ms-$4-$$"
  ( umask 077
    mkdir -p "$dir" && _unsent_private "$dir" &&
      printf '%s\n' "$3" >"$dir/.transcript.$$" && mv -f "$dir/.transcript.$$" "$dir/transcript-$path" &&
      _unsent_write "$dir/$name" "$2:$4:" "$4" "$sha" "$ts" "$fp" 0 0 "$len" 0 ) 2>/dev/null || return 1
  printf '%s/%s' "$dir" "$name"
}

# The records are written and deleted by name, so a link must not lead elsewhere.
_unsent_private() {  # session directory
  local d
  for d in "$(unsent_dir)" "$(unsent_dir)/s" "$1"; do
    [ -d "$d" ] && [ ! -L "$d" ] && [ -O "$d" ] || return 1
  done
}

_unsent_write() {  # path, id, role, hash, time, sign-in, tries, passed, length, refusals
  local tmp
  tmp="${1%/*}/.${1##*/}.$$"
  ( umask 077; printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$2" "$3" "$4" "$5" "$6" "$7" "$8" "$9" "${10}" >"$tmp" ) 2>/dev/null &&
    mv -f "$tmp" "$1" 2>/dev/null
}

# ------------------------------------------------------------------- the lock
# A file with the pid of the background subshell, not $$: that is the hook, which
# has already exited. A holder that was killed is replaced at once. A live one keeps
# the lock however old it is, because a computer that slept makes it look old.
_unsent_lock() {  # session directory, tries
  local d n
  d="$1/.lock"; n="$2"
  _unsent_private "$1" || return 1
  _unsent_pid=$(exec sh -c 'echo "$PPID"')
  [ -n "$_unsent_pid" ] || return 1
  while [ "$n" -gt 0 ]; do
    # Read again: a hook that slept before it wrote its pid can have lost the file.
    if _brains_make_once "$d" "$_unsent_pid" && [ "$(_unsent_holder "$d")" = "$_unsent_pid" ]; then
      _unsent_locked="$d"
      return 0
    fi
    if _unsent_abandoned "$d"; then
      _unsent_break "$d"
    else
      [ "$n" -gt 1 ] && sleep 0.25
    fi
    n=$((n - 1))
  done
  return 1
}

_unsent_holder() { cat "$1" 2>/dev/null; }
_unsent_old() { [ -n "$(find "$1" -maxdepth 0 -mmin +4 2>/dev/null)" ]; }

# No process holds it: the holder is gone, or it died before it wrote its pid, or
# the pid now belongs to another program.
_unsent_abandoned() {  # lock file
  local pid args
  pid=$(_unsent_holder "$1")
  [ -z "$pid" ] || kill -0 "$pid" 2>/dev/null || return 0
  _unsent_old "$1" || return 1
  [ -n "$pid" ] || return 0
  # Small systems have no ps that takes these options. When nothing names the
  # program, the age decides: a lock that stays for ever loses each later turn.
  args=$({ tr '\0' ' ' <"/proc/$pid/cmdline" || ps -ww -o args= -p "$pid"; } 2>/dev/null)
  case "$args" in *brains-turn.sh*|*brains-codex-unsent.sh*) return 1 ;; esac
}

# One hook at a time looks again and removes it. Without this, a slow hook that saw
# the dead holder would remove the lock that a faster one has taken since. The right
# to remove names its holder too, so a hook that sleeps here keeps it.
_unsent_break() {  # lock file
  if _brains_make_once "$1.take" "$_unsent_pid"; then
    _unsent_abandoned "$1" && [ "$(_unsent_holder "$1.take")" = "$_unsent_pid" ] && rm -f "$1" 2>/dev/null
    [ "$(_unsent_holder "$1.take")" != "$_unsent_pid" ] || rm -f "$1.take" 2>/dev/null
  else
    _unsent_abandoned "$1.take" && rm -f "$1.take" 2>/dev/null
    sleep 0.25
  fi
  return 0
}

unsent_unlock() {
  local d
  d="$_unsent_locked"
  [ -n "$d" ] || return 0
  _unsent_locked=""
  [ "$(_unsent_holder "$d")" != "$_unsent_pid" ] || rm -f "$d" 2>/dev/null
  return 0
}

# ---------------------------------------------------------------- the account
_unsent_account_of() {  # sign-in
  local a
  a=""
  [ -f "$(unsent_dir)/acct/$1" ] && read -r a <"$(unsent_dir)/acct/$1" 2>/dev/null
  _unsent_is_account "$a" && printf '%s' "$a"
}
_unsent_is_account() { case "$1" in *[!0-9a-f]*) return 1 ;; esac; [ "${#1}" -eq 32 ]; }

# The last answer named the account of the sign-in in use; keep it.
_unsent_learn_account() {
  local a
  a=$(printf '%s' "$BRAINS_HTTP_BODY" | jq -r '.account // empty' 2>/dev/null)
  _unsent_is_account "$a" && [ -n "$_unsent_fp" ] || return 1
  [ -z "$(_unsent_account_of "$_unsent_fp")" ] || return 0
  _unsent_keep_account "$a"
}
_unsent_no_account() { [ -e "$(unsent_dir)/acct/$_unsent_fp" ] || _unsent_keep_account -; }
# Written in one step, because two hooks can do it at the same time as a third one reads it.
_unsent_keep_account() {  # account or -
  local d tmp
  d="$(unsent_dir)/acct"; tmp="$d/.$_unsent_fp.$$.$RANDOM"
  ( umask 077; mkdir -p "$d" && [ ! -L "$d" ] && printf '%s\n' "$1" >"$tmp" && mv -f "$tmp" "$d/$_unsent_fp" ) 2>/dev/null
}

# Ask the server whose sign-in this is. It is a question without text, and it also
# shows if the sign-in may write.
# 0: the account is known now. 1: a server that knows no accounts and no turn ids; it
# checks the sign-in first and then refuses the question as an incomplete turn.
# 2: no answer.
_unsent_ask() {  # seconds
  [ "$SECONDS" -lt "$_unsent_stop_at" ] && _unsent_signed_in || return 2
  ingest_once '{"probe":true}' "${1:-20}"
  if [ "$_outcome" = "ok" ]; then
    _unsent_learn_account && return 0
    # For example the sign-in page of a network.
    _outcome="unconfirmed"
  fi
  [ "${BRAINS_HTTP_CODE:-}" = "400" ] || return 2
  _unsent_no_accounts=1
  _unsent_no_account
  return 1
}

# Asked when a sign-in is first seen: if each of its turns fails until it is replaced,
# nothing else says whose they are. A server that knows no accounts is asked once,
# and its first answer with one replaces the mark.
_unsent_meet_account() {
  [ -z "$_unsent_fp" ] || [ -e "$(unsent_dir)/acct/$_unsent_fp" ] || _unsent_ask 5
  return 0
}

# Does the server know turn ids? 0: yes. 1: no. 2: it could not be asked now.
_unsent_knows_ids() {
  [ -z "$(_unsent_account_of "$_unsent_fp")" ] || return 0
  [ "$_unsent_no_accounts" = "0" ] || return 1
  _unsent_ask
}

# U3. 0: same account. 1: another one, or not known. 2: could not ask now.
_unsent_same_account() {  # sign-in of the record
  local theirs ours
  [ "$1" = "$_unsent_fp" ] && return 0
  theirs=$(_unsent_account_of "$1")
  [ -n "$theirs" ] || return 1
  _unsent_knows_ids || return "$?"
  ours=$(_unsent_account_of "$_unsent_fp")
  [ "$theirs" = "$ours" ]
}

# ------------------------------------------------------------------- the text
# Sets _unsent_text from the transcript. The reader takes one line at a time and
# skips any that is not whole JSON, so a half-written line costs only itself.
# Returns 1 when it is not there, 2 when the time is up, 3 when it can be in a
# transcript that cannot be read now.
_unsent_read_text() {  # session directory, id, role, hash, length
  local file prompt from line t missing
  prompt="${2%%:*}"; missing=1
  for t in "$1"/transcript-*; do
    file=$(cat "$t" 2>/dev/null)
    [ -f "$file" ] && [ -r "$file" ] || { missing=3; continue; }
    from=$(env LC_ALL=C grep -n -F -m 1 -- "$prompt" "$file" 2>/dev/null | cut -d: -f1)
    [ -n "$from" ] || continue
    while IFS= read -r line; do
      [ "$SECONDS" -lt "$_unsent_stop_at" ] || return 2
      [ "$(printf '%s' "$line" | jq -j "$_UNSENT_NORM norm" 2>/dev/null | _unsent_sha)" = "$4" ] || continue
      _unsent_text=$(printf '%s' "$line" | jq -j . 2>/dev/null)
      return 0
    done < <(_unsent_candidates "$file" "$from" "$prompt" "$3" "$5")
  done
  # Only the text the hook was given is sent, so a row that differs is no match.
  _unsent_text=""
  return "$missing"
}

# One JSON string per line: each text of the right length that could be the turn,
# most likely first. A reply comes trimmed, as the hook was given it.
_unsent_candidates() {  # transcript, first line, prompt id, role, length
  if [ "$4" = "user" ]; then
    tail -n "+$2" "$1" 2>/dev/null | env LC_ALL=C grep -F -m 50 -- "$3" | jq -Rc --arg p "$3" --argjson len "$5" "$_UNSENT_NORM"'
      fromjson? | select(type == "object" and .type == "user" and .promptId == $p
        and .isMeta != true and .isSidechain != true)
      | .message.content
      | if type == "string" then [.] elif type == "array"
        then [.[] | select(type == "object" and .type == "text") | .text] | [join("\n")] + . else [] end
      | (map(select(test("<command-name>"))
             | (capture("<command-name>(?<n>[^<]*)</command-name>").n) as $n
             | ((capture("<command-args>(?<a>[\\s\\S]*?)</command-args>").a) // "") as $a
             | if $a == "" then $n else $n + " " + $a end)) + .
      | .[] | select((norm | length) == $len)' 2>/dev/null
  else
    # A reply is near its prompt, so the reading stops some prompts later.
    tail -n "+$2" "$1" 2>/dev/null | env LC_ALL=C awk -v p="$3" '
      match($0, /"promptId":"[^"]*"/) {
        q = substr($0, RSTART + 12, RLENGTH - 13)
        if (q != last && q != p && ++n > 10) exit
        last = q
      }
      { print }' 2>/dev/null | env LC_ALL=C grep -F '"assistant"' | jq -Rnc --argjson len "$5" "$_UNSENT_NORM"'
      reduce (inputs | fromjson? | select(type == "object" and .type == "assistant" and .isSidechain != true)
              | {id: .message.id, t: [.message.content[]? | select(type == "object" and .type == "text") | .text]}
              | select(.t | length > 0)) as $m ([];
        if length > 0 and $m.id != null and .[-1].id == $m.id then .[-1].t += $m.t else . + [$m] end)
      | reverse | .[] | .t | (.[], (select(length > 1) | join("\n"), join("\n\n"), join("")))
      | norm | select(length == $len)' 2>/dev/null
  fi
}

# ----------------------------------------------------------------- the sender
_unsent_any() {  # session directory
  local f
  for f in "$1"/[0-9]*; do [ ! -f "$f" ] || return 0; done
  return 1
}

# The next record of a run: the first one after the last one handled. But right after a
# turn failed that has failed often, the one with the fewest tries, because only a turn
# that is stored shows that the server works. The first tries count the same, so that
# a turn with one failure still goes before the turns after it.
# These are taken out of order, so their names are kept too.
_unsent_next() {  # session directory, last name, names out of order, "fewest" or nothing; sets _unsent_file
  local f id role sha ts fp tries rest least
  _unsent_file=""; least=""
  for f in "$1"/[0-9]*; do
    [ -f "$f" ] || continue
    [ -n "$2" ] && ! [[ "${f##*/}" > "$2" ]] && continue
    case "$3" in *"/${f##*/}/"*) continue ;; esac
    if [ -z "$4" ]; then _unsent_file="$f"; return 0; fi
    tries=""
    IFS=$'\t' read -r id role sha ts fp tries rest <"$f" 2>/dev/null
    case "$tries" in ''|*[!0-9]*) tries=0 ;; esac
    [ "$tries" -ge "$UNSENT_SKIP_TRIES" ] || tries="$UNSENT_SKIP_TRIES"
    if [ -z "$least" ] || [ "$tries" -lt "$least" ]; then least="$tries"; _unsent_file="$f"; fi
  done
  [ -n "$_unsent_file" ]
}

# Returns 1 when the run has to stop: out of time, or the server is not taking
# turns now.
_unsent_session() {  # session directory, own record, own text
  local dir own content last ahead prev f id role sha ts fp tries passed len refused sent began payload failed failures stored
  dir="$1"; own="$2"; content="$3"; last=""; ahead="/"; failed=""; failures=0; stored=0
  while _unsent_next "$dir" "$last" "$ahead" "${failed:+fewest}"; do
    [ "$SECONDS" -lt "$_unsent_stop_at" ] || return 1
    f="$_unsent_file"; prev="$last"
    if [ -n "$failed" ]; then ahead="$ahead${f##*/}/"; else last="${f##*/}"; fi
    id=""; role=""; sha=""; ts=""; fp=""; tries=""; passed=""; len=""; refused=""
    IFS=$'\t' read -r id role sha ts fp tries passed len refused <"$f" 2>/dev/null
    case "$passed" in ''|*[!0-9]*) passed=0 ;; esac
    case "$refused" in ''|*[!0-9]*) refused=0 ;; esac
    case "$len" in ''|*[!0-9]*) tries="" ;; esac
    case "$tries" in ''|*[!0-9]*) rm -f "$f" 2>/dev/null; continue ;; esac

    _unsent_same_account "$fp"
    case "$?" in
      0) ;;
      1)
        [ "$f" != "$own" ] || log "capture $role: kept, the account of its sign-in is not known to be this one"
        continue ;;
      *)
        [ "$SECONDS" -lt "$_unsent_stop_at" ] || return 1
        if [ "$_outcome" = "expired" ] && ingest_renew; then last="$prev"; ahead="${ahead%"${f##*/}/"}"; continue; fi
        capture_log "$role" "$_outcome"
        return 1 ;;
    esac

    if [ "$f" = "$own" ]; then
      _unsent_text="$content"
    else
      _unsent_read_text "$dir" "$id" "$role" "$sha" "$len"
      case "$?" in
        0) ;;
        2) return 1 ;;
        # Kept for a later run. Without turn ids on the server it cannot be sent
        # after a later turn (U4), so there it is dropped below.
        3)
          _unsent_knows_ids
          case "$?" in 0) continue ;; 2) return 1 ;; esac
          _unsent_text="" ;;
        *) _unsent_text="" ;;
      esac
    fi
    if [ -z "$_unsent_text" ]; then
      # The client may not have written the row yet, and then the turn's own hook
      # is waiting to send it.
      [ -n "$(find "$f" -mmin +1 2>/dev/null)" ] || return 1
      log "capture $role: dropped, not in the transcript"
      rm -f "$f" 2>/dev/null
      continue
    fi

    # Decided once and written down before the first request: another version of the
    # filter could give another id, and a turn that is stored would be stored again.
    # A record without a hash in its id has sent nothing yet. One of an earlier version has a
    # hash without the key ("k") there and gets a new id too: a turn that is stored two times
    # is a smaller harm than a hash that lets its reader try passwords.
    began="$SECONDS"
    sent="$id"
    case "${id##*:}" in
      k*) ;;
      *)
        sent=$(_unsent_sent_id "$id" "$_unsent_text")
        if [ -n "$sent" ]; then
          id="$sent"
          _unsent_write "$f" "$id" "$role" "$sha" "$ts" "$fp" "$tries" "$passed" "$len" "$refused" || sent=""
        fi ;;
    esac
    payload=""
    [ -z "$sent" ] || payload=$(printf '%s' "$_unsent_text" | ingest_payload "${dir##*/}" "$role" "$sent" "$ts") || payload=""
    # A turn whose filter needs most of a run must not hold back its session for days.
    if [ "$SECONDS" -ge "$_unsent_stop_at" ] && [ $(((SECONDS - began) * 2)) -ge "$UNSENT_RUN_SECONDS" ]; then
      tries=$((tries + 1))
      log "capture $role: not sent, the secret filter took $((SECONDS - began)) seconds"
      if [ "$tries" -ge "$UNSENT_DROP_TRIES" ]; then
        log "capture $role: dropped after $tries tries"
        rm -f "$f" 2>/dev/null
      else
        _unsent_write "$f" "$id" "$role" "$sha" "$ts" "$fp" "$tries" "$passed" "$len" "$refused"
      fi
      return 1
    fi
    # Again, because a question to the server can have come first.
    [ "$SECONDS" -lt "$_unsent_stop_at" ] && _unsent_signed_in || return 1
    if [ -n "$payload" ]; then
      ingest_once "$payload"
    else
      # The secret filter failed. A later hook tries again.
      _outcome="unfiltered"; BRAINS_HTTP_CODE=""
    fi
    if [ "$_outcome" = "expired" ]; then
      if ingest_renew; then last="$prev"; ahead="${ahead%"${f##*/}/"}"; continue; fi
      capture_log "$role" expired
      return 1
    fi

    # A proxy or a sign-in page can answer 200 too.
    if [ "$_outcome" = "ok" ] &&
       [ "$(printf '%s' "$BRAINS_HTTP_BODY" | jq -r '.ok == true and .page_id != null' 2>/dev/null)" != "true" ]; then
      _outcome="unconfirmed"
    fi
    # A 403 can be for the turn, for example from a filter in front of the server, or
    # for the sign-in. It is for the turn when the same sign-in gets an answer.
    if [ "$_outcome:${BRAINS_HTTP_CODE:-}" = "rejected:403" ]; then
      _unsent_ask
      if [ "$?" -lt 2 ]; then _outcome="error"; else _outcome="rejected"; fi
      BRAINS_HTTP_CODE=403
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
        stored=1
        [ -z "$failed" ] || _unsent_passed "$failed"
        failed="" ;;
      unreachable|error|unconfirmed|unfiltered)
        capture_log "$role" "$_outcome"
        case "${BRAINS_HTTP_CODE:-}" in 408|425|429) return 1 ;; esac
        tries=$((tries + 1))
        case "${BRAINS_HTTP_CODE:-}" in 404) ;; 4??) refused=$((refused + 1)) ;; esac
        _unsent_write "$f" "$id" "$role" "$sha" "$ts" "$fp" "$tries" "$passed" "$len" "$refused"
        case "${BRAINS_HTTP_CODE:-}" in
          404) ;;
          4??)
            [ "$refused" -ge "$UNSENT_REFUSED_TRIES" ] || return 1
            log "capture $role: dropped after $refused refusals status=$BRAINS_HTTP_CODE"
            rm -f "$f" 2>/dev/null
            continue ;;
        esac
        # A turn the server can never store must not hold back all others.
        # Without turn ids on the server it does: a turn cannot follow a later one (U4).
        [ "$tries" -ge "$UNSENT_SKIP_TRIES" ] && _unsent_knows_ids || return 1
        [ "$stored" = "0" ] || _unsent_passed "$f"
        # Two failures end a run, so an outage costs two requests for each hook.
        failures=$((failures + 1))
        [ "$failures" -lt 2 ] || return 1
        [ "$stored" = "1" ] || failed="$f" ;;
      *)
        capture_log "$role" "$_outcome"
        return 1 ;;
    esac
  done
  return 0
}

# This turn failed in a run that stored another one.
_unsent_passed() {  # record
  local id role sha ts fp tries passed len refused
  IFS=$'\t' read -r id role sha ts fp tries passed len refused <"$1" 2>/dev/null
  case "$passed" in ''|*[!0-9]*) passed=0 ;; esac
  passed=$((passed + 1))
  if [ "$passed" -ge "$UNSENT_DROP_TRIES" ]; then
    log "capture $role: dropped after $tries failed, other turns were stored"
    rm -f "$1" 2>/dev/null
  else
    _unsent_write "$1" "$id" "$role" "$sha" "$ts" "$fp" "$tries" "$passed" "$len" "${refused:-0}"
  fi
}

# Is it time to try a closed session again? Its last turn has no later one that
# shows it can never be stored, so after some tries each wait is twice the one
# before, up to an hour. The time of the last try is the time of the file. Each
# record counts, because the first one can be of another account.
_unsent_due() {  # session directory
  local f id role sha ts fp tries rest
  for f in "$1"/[0-9]*; do
    tries=""
    IFS=$'\t' read -r id role sha ts fp tries rest <"$f" 2>/dev/null
    case "$tries" in ''|*[!0-9]*) continue ;; esac
    tries=$((tries - UNSENT_SKIP_TRIES))
    [ "$tries" -ge 0 ] || continue
    [ "$tries" -le 6 ] || tries=6
    [ -n "$(find "$f" -mmin +"$((1 << tries))" 2>/dev/null)" ] || return 1
  done
  return 0
}

# Send this session's records, then those that other sessions left behind: a
# session closed while the server was away has no later hook of its own. The lock
# changes the time of a session's folder, so the one tried last goes to the end.
unsent_send() {  # own record, own text
  local dir d
  dir="${1%/*}"
  unsent_prune
  _unsent_fp=$(unsent_fingerprint)
  _unsent_stop_at=$((SECONDS + UNSENT_RUN_SECONDS))
  _unsent_lock "$dir" "$UNSENT_LOCK_TRIES" || return 0
  _unsent_meet_account
  _unsent_session "$dir" "$1" "$2" || return 0
  unsent_unlock
  while IFS= read -r d <&3; do
    d="$(unsent_dir)/s/$d"
    [ "$SECONDS" -lt "$_unsent_stop_at" ] || return 0
    [ "$d" != "$dir" ] && _unsent_any "$d" && _unsent_due "$d" || continue
    _unsent_lock "$d" 1 || continue
    if ! _unsent_session "$d" "" ""; then
      # A turn the server cannot store holds back its own session only.
      case "$_outcome:${BRAINS_HTTP_CODE:-}" in
        *:408|*:425|*:429) return 0 ;;
        error:*|unconfirmed:*|unfiltered:*|ok:*) ;;
        *) return 0 ;;
      esac
    fi
    unsent_unlock
  done 3< <(ls -1tr "$(unsent_dir)/s" 2>/dev/null)
  return 0
}

# A turn the server did not take for a week is given up. Its age is in its name,
# because each try writes the file again.
unsent_prune() {
  local root now f ms n
  root=$(unsent_dir); n=0
  [ -d "$root/s" ] && [ ! -L "$root" ] && [ ! -L "$root/s" ] || return 0
  now=$(date +%s)
  for f in "$root/s"/*/[0-9]*; do
    [ -f "$f" ] && [ ! -L "${f%/*}" ] || continue
    ms="${f##*/}"; ms="${ms%%-*}"
    case "$ms" in *[!0-9]*) continue ;; esac
    [ $((ms / 1000)) -lt $((now - UNSENT_KEEP_DAYS * 86400)) ] || continue
    rm -f "$f" 2>/dev/null && n=$((n + 1))
  done
  [ "$n" -eq 0 ] || printf '[%s] [prune] capture: dropped %s unsent after %s days\n' \
    "$(date -u +%FT%TZ)" "$n" "$UNSENT_KEEP_DAYS" >>"$(brains_state_dir)/brains.log" 2>/dev/null
  find "$root/s" -mindepth 1 -maxdepth 1 -type d -mtime +"$UNSENT_KEEP_DAYS" 2>/dev/null | while IFS= read -r f; do
    ! _unsent_any "$f" || continue
    rm -f "$f"/transcript-* "$f"/.transcript.* "$f"/.[0-9]* "$f"/.lock* 2>/dev/null
    rmdir "$f" 2>/dev/null
  done
  # An account stays as long as a record may need it.
  [ -d "$root/acct" ] && [ ! -L "$root/acct" ] || return 0
  find "$root/acct" -type f -mtime +"$((UNSENT_KEEP_DAYS * 2))" -delete 2>/dev/null
  return 0
}
