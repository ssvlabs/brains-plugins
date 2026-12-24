#!/usr/bin/env bash
# brains plugin — per-turn hook. Registered on BOTH UserPromptSubmit and Stop.
# One script, branching on the stdin payload:
#
#   UserPromptSubmit  (has .prompt)            -> ingest the USER turn, then run
#                                                 the inbox engine in `prompt`
#                                                 mode (light: notifications +
#                                                 stdout micro-inject) and the
#                                                 operator user hooks. Fires
#                                                 BEFORE the model acts, so any
#                                                 inbox/profile context lands in
#                                                 this turn.
#   Stop              (has .transcript_path)   -> ingest the ASSISTANT turn, then
#                                                 run the inbox engine in `stop`
#                                                 mode (notifications only, no
#                                                 stdout). Fires AFTER the turn.
#
# Ingest is the Claude Code capture path. It needs a credential, which comes
# from lib/brains-credential.sh: an explicitly configured token if there is one,
# otherwise the client's own MCP OAuth store. Codex captures through the
# mcp_tool hooks in codex-capture-hooks.json, over its own MCP sign-in, so there
# this script runs only the inbox engine. Where the hooks do not run at all
# (claude.ai web) save_chat_session is the only path.
set -u

# The same hook implementation serves both clients. Codex defines PLUGIN_ROOT;
# Claude Code invokes the explicit claude-hooks.json map without it.
CLIENT="claude"
[ -n "${PLUGIN_ROOT:-}" ] && CLIENT="codex"

BASE="${CLAUDE_PLUGIN_OPTION_ENDPOINT:-${BRAINS_ENDPOINT:-https://mcp.mybrains.ai}}"
BASE="${BASE%/}"

HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIB="$HOOK_DIR/lib/brains-inbox.sh"
CRED_LIB="$HOOK_DIR/lib/brains-credential.sh"
UNSENT_LIB="$HOOK_DIR/lib/brains-unsent.sh"

INPUT=$(cat)
SESSION=$(printf '%s' "$INPUT" | jq -r '.session_id // empty' 2>/dev/null)
[ -z "$SESSION" ] && exit 0

PROMPT=$(printf '%s' "$INPUT" | jq -r '.prompt // empty' 2>/dev/null)
TRANSCRIPT=$(printf '%s' "$INPUT" | jq -r '.transcript_path // empty' 2>/dev/null)
PROMPT_ID=$(printf '%s' "$INPUT" | jq -r '.prompt_id // empty' 2>/dev/null)
LAST_ASSISTANT=$(printf '%s' "$INPUT" | jq -r '.last_assistant_message // empty' 2>/dev/null)

STATE_DIR="${BRAINS_STATE_DIR:-${PLUGIN_DATA:-${CLAUDE_PLUGIN_DATA:-$HOME/.claude/brains}}}"

# ---- current time, ahead of the capture gate --------------------------------
# Inject the current LOCAL time, but at MOST once per clock-hour per session
# (first turn of a session + whenever the hour rolls over) — not every turn, so
# the model has an accurate "now" without per-turn noise.
#
# This runs BEFORE any credential work on purpose. It has nothing to do with
# capture, and while it sat behind the credential gate a user without a token
# silently lost accurate time injection as collateral.
if [ -n "$PROMPT" ]; then
  _now_key=$(date '+%Y%m%d%H')
  _now_file="$STATE_DIR/now-$SESSION"
  if [ "$_now_key" != "$(cat "$_now_file" 2>/dev/null)" ]; then
    mkdir -p "$(dirname "$_now_file")" 2>/dev/null && printf '%s' "$_now_key" > "$_now_file" 2>/dev/null
    printf '<!-- brains:now -->now: %s<!-- /brains:now -->\n' "$(date '+%a %Y-%m-%d %H:%M %Z (%z)')"
  fi
fi

# ---- Codex: inbox only ------------------------------------------------------
if [ "$CLIENT" = "codex" ]; then
  if [ -n "$PROMPT" ]; then
    [ -x "$LIB" ] && "$LIB" prompt "$SESSION"
  elif [ -n "$LAST_ASSISTANT" ] || [ -n "$TRANSCRIPT" ]; then
    ACTIVE=$(printf '%s' "$INPUT" | jq -r '.stop_hook_active // false' 2>/dev/null)
    [ "$ACTIVE" = "true" ] && exit 0
    [ -x "$LIB" ] && "$LIB" stop "$SESSION"
  fi
  exit 0
fi

# A Stop that another hook continued adds no turn, so it does not read the sign-in.
[ -n "$PROMPT" ] || [ "$(printf '%s' "$INPUT" | jq -r '.stop_hook_active // false' 2>/dev/null)" != "true" ] || exit 0

# ---- capture credential -----------------------------------------------------
[ -r "$CRED_LIB" ] || exit 0
# shellcheck source=lib/brains-credential.sh
. "$CRED_LIB" || exit 0
# shellcheck source=lib/brains-unsent.sh
. "$UNSENT_LIB" || exit 0

BRAINS_CRED_CLIENT="$CLIENT"
# The endpoint set comes from the resolver so both hooks agree on which URLs
# exist; health is keyed by the origin each one resolves to.
brains_resolve_endpoints "$BASE"

LOG="$STATE_DIR/brains.log"
_mode="turn"
[ -n "$PROMPT" ] || _mode="stop"
log() { mkdir -p "$STATE_DIR" 2>/dev/null; printf '[%s] [%s] %s\n' "$(date -u +%FT%TZ)" "$_mode" "$*" >> "$LOG" 2>/dev/null; }

# A busy machine can pass the time limit of the read, which says nothing about
# the sign-in, so a file is read once more when its read failed or the time ran out. Never the keychain:
# each read of it can show the user a prompt.
_resolved=1
brains_resolve_credential "$BASE" || _resolved=0
if [ "$_resolved" = "0" ] && [ "$BRAINS_CRED_UNREAD$BRAINS_CRED_TRUNCATED" != "00" ] &&
   ! unsent_keychain_failed; then
  brains_resolve_credential "$BASE" && _resolved=1
fi
if [ "$_resolved" = "0" ]; then
  # No credential, or more than one that could be the right one. Record it so
  # the session-start hook can say so once, then behave exactly as before:
  # no request, no error, no noise on this turn.
  brains_health_note ingest "$BRAINS_URL_INGEST" "$BRAINS_CRED_STATE"
  [ "$BRAINS_CRED_STATE" = "no-credential" ] || log "capture: not sent, sign-in $BRAINS_CRED_STATE"
  exit 0
fi

# Claude Code can renew the sign-in with this very prompt or reply, after the turn has used the old one.
"$HOOK_DIR/brains-account.sh" turn

# One line per outcome, and a healthy one only the first time in a session, so
# the log answers "is capture working" without growing by two lines a turn.
# Before this the log had never carried a single line about capture, which is
# why a credential that stopped working went unnoticed for eleven days.
capture_log() {  # role, outcome
  local role outcome marker
  role="$1"; outcome="$2"
  if [ "$outcome" = "ok" ]; then
    marker="$STATE_DIR/capok-$SESSION"
    [ -f "$marker" ] && return 0
    printf '%s' '1' > "$marker" 2>/dev/null
  fi
  log "capture $role: $outcome status=${BRAINS_HTTP_CODE:-none} source=$BRAINS_CRED_SOURCE"
}

# The request body, from the turn's text on stdin: an argument has a size limit
# that a long turn passes, and other users can read it in the process list.
# Known secrets are removed from the text here, so no request can hold one. The body
# comes from the same jq run: without the filter there is no body, and nothing is sent.
ingest_payload() {  # session, role, turn id, time
  jq -L "$HOOK_DIR/lib" -Rsc --arg s "$1" --arg r "$2" --arg id "${3:-}" --arg ts "${4:-}" --arg client "$CLIENT" \
    'include "brains-secrets";
     {session_id:$s, role:$r, content:remove_secrets, client:$client, client_type:"cli"}
     + (if $id == "" then {} else {turn_id:$id, ts:$ts} end)'
}

ingest_once() {  # payload, seconds; sets _outcome
  # An explicit ceiling: the request is backgrounded, and an unbounded one would
  # linger instead of exiting. It is far above a normal answer, because a request
  # given up on early may still be stored.
  if brains_request ingest "$BRAINS_URL_INGEST" --max-time "${2:-20}" \
       -X POST -H "Content-Type: application/json" --data-binary @- < <(printf '%s' "$1"); then
    _outcome="ok"
  elif [ "$BRAINS_HTTP_BLOCKED" = "1" ]; then
    _outcome="blocked"
  elif [ "$BRAINS_HTTP_EXPIRED" = "1" ]; then
    _outcome="expired"
    [ "$_ingest_renewed" = "1" ] && _outcome="rejected"
  else
    case "${BRAINS_HTTP_CODE:-}" in
      401|403) _outcome="rejected" ;;
      ''|000)  _outcome="unreachable" ;;
      *)       _outcome="error" ;;
    esac
  fi
}

# A turn refused because the sign-in token is past its life gets one more try.
# The keepalive hook in claude-keepalive-hooks.json makes Claude Code renew the
# sign-in while this hook runs, and has 5 seconds to do it; the wait outlasts
# that, then the store is read again. Still expired means nothing renewed it,
# and that is recorded as a refusal so the sign-in note is raised; it stays
# raised until an answer other than expired replaces the record.
_ingest_renewed=0
ingest_renew() {
  # A directory of its own: the hook's exit removes the one it resolved into.
  _brains_cfg_suffix="retry.$RANDOM"
  sleep 6
  brains_resolve_credential "$BASE" || return 1
  _brains_expired_final=1
  _ingest_renewed=1
  _unsent_fp=$(unsent_fingerprint); _unsent_read_at="$SECONDS"
  return 0
}

# A turn without a record: sent now, and not again later.
ingest_send() {  # role, payload
  local old
  [ -n "$2" ] || { log "capture $1: not sent, the secret filter failed"; return 0; }
  old=$(unsent_fingerprint)
  _unsent_fp="$old"
  _unsent_stop_at=$((SECONDS + UNSENT_RUN_SECONDS))
  ingest_once "$2"
  if [ "$_outcome" != "expired" ]; then
    capture_log "$1" "$_outcome"
    # For the turn that finds this sign-in expired; a configured token has no renewal.
    [ "$_outcome:$BRAINS_CRED_SOURCE" != "ok:claude-oauth" ] || _unsent_meet_account
    return 0
  fi
  ingest_renew || { capture_log "$1" expired; return 0; }
  # Another user can have signed in during the wait.
  _unsent_stop_at=$((SECONDS + UNSENT_RUN_SECONDS))
  if ! _unsent_same_account "$old"; then
    log "capture $1: not sent, the account of its sign-in is not known to be this one"
    return 0
  fi
  _unsent_signed_in || return 0
  ingest_once "$2"
  if [ "$_outcome" = "ok" ]; then
    log "capture $1: ok after renewal status=${BRAINS_HTTP_CODE:-none} source=$BRAINS_CRED_SOURCE"
  else
    capture_log "$1" "$_outcome"
  fi
}

ingest() {  # role, content
  local role content record
  role="$1"; content="$2"
  [ -z "$content" ] && return 0
  record=$(unsent_add "$SESSION" "$PROMPT_ID" "$TRANSCRIPT" "$role" "$content")
  # Fire-and-forget, so this request outlives the hook. It takes its own lease
  # on the credential first — the hook's exit would otherwise remove the config
  # while curl was still starting up, and the POST would go out unauthenticated.
  # Its output is closed so a client that reads the hook's pipes to their end
  # does not wait out the retry.
  _lease=$(brains_cred_lease) || return 0
  ( BRAINS_CRED_CONFIG="$_lease"
    trap 'unsent_unlock; brains_cred_return "$BRAINS_CRED_CONFIG"' EXIT
    if [ -n "$record" ]; then
      unsent_send "$record" "$content"
    else
      ingest_send "$role" "$(printf '%s' "$content" | ingest_payload "$SESSION" "$role")"
    fi
    unsent_unlock
    brains_cred_return "$BRAINS_CRED_CONFIG" ) >/dev/null 2>&1 &
}

if [ -n "$PROMPT" ]; then
  # ---- UserPromptSubmit: ingest user message, light inbox + user hooks -----
  ingest user "$PROMPT"

  [ -x "$LIB" ] && "$LIB" prompt "$SESSION"

elif [ -n "$LAST_ASSISTANT" ] || [ -n "$TRANSCRIPT" ]; then
  # ---- Stop: ingest the last assistant text block, drain notifications ------
  # The transcript is the fallback: it can be hundreds of megabytes, and this
  # part of the hook holds up the session.
  CONTENT="$LAST_ASSISTANT"
  if [ -z "$CONTENT" ] && [ -f "$TRANSCRIPT" ]; then
    CONTENT=$(jq -rs "$_UNSENT_NORM"'[.[] | select(.type=="assistant") | .message.content[]? | select(.type=="text") | .text] | last // "" | norm' \
      "$TRANSCRIPT" 2>/dev/null)
  fi
  ingest assistant "$CONTENT"

  [ -x "$LIB" ] && "$LIB" stop "$SESSION"
fi

exit 0
