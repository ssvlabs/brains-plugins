#!/usr/bin/env bash
# brains plugin — asks brains which account the sign-in in use belongs to, and keeps the
# answer for lib/brains-unsent.sh (U3).
#
# A sign-in lives one hour and Claude Code replaces it. When a turn finds it expired, the
# new one may send that turn only if both belong to one account, and an expired sign-in can
# no longer be asked. So each sign-in is asked while it is valid, also when no turn uses it.
# Claude Code renews it when it connects, with a prompt or a reply, and with a brains tool:
#
#   brains-start.sh   "start": looks some times, because the client connects at the same time
#   brains-turn.sh    "turn": looks after the renewal that the prompt or reply can cause
#   PostToolUse, PostToolUseFailure   no argument: looks after a brains tool
#
# The question holds no chat text. Everything runs in the background, so no hook waits.
set -u

[ -z "${PLUGIN_ROOT:-}" ] || exit 0   # Codex captures with its own sign-in

ACCOUNT_LOOKS_START="3 12 30"   # seconds after the start of the hook; the inbox reads the sign-in at 0
ACCOUNT_LOOKS="6 20"            # the second one only when the first got no answer

MODE="${1:-tool}"
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ "$MODE" != "tool" ] || cat >/dev/null

# Many tools can run together, so of these only the last one looks: it sees each renewal
# before it. A time far ahead comes from a clock that was set back.
_account_wait() {  # seconds after now; 1 when a later tool looks
  local file due mine other rest
  if [ "$MODE" != "tool" ]; then sleep "$1"; return 0; fi
  file="$(unsent_dir)/.look"
  due=$(($(date +%s) + $1))
  other=""
  [ -f "$file" ] && read -r other rest <"$file" 2>/dev/null
  case "$other" in ''|*[!0-9]*) other=0 ;; esac
  [ "$other" -lt "$due" ] || [ "$other" -gt $((due + 60)) ] || return 1
  mine="$due $$"
  ( umask 077; mkdir -p "${file%/*}" && [ ! -L "${file%/*}" ] && printf '%s\n' "$mine" >"$file.$$" &&
      mv -f "$file.$$" "$file" ) 2>/dev/null || return 1
  sleep "$1"
  read -r other <"$file" 2>/dev/null
  [ "$other" = "$mine" ]
}

# 0: the account is known. 1: look again later. 2: nothing to look for.
_account_look() {
  if ! brains_resolve_credential "$BASE"; then
    # Each read of the keychain can show the user a prompt, so one that failed is the last.
    # Without a keychain, or without a sign-in, look again.
    unsent_keychain_failed && return 2
    return 1
  fi
  rm -f "$(unsent_dir)/.look-off" 2>/dev/null
  [ "$BRAINS_CRED_SOURCE" = "claude-oauth" ] || return 2   # nothing renews a configured token
  _unsent_fp=$(unsent_fingerprint)
  [ -n "$_unsent_fp" ] || return 1
  [ ! -e "$(unsent_dir)/acct/$_unsent_fp" ] || return 0
  # Its own name in the health records: this answer must not raise or clear a note about capture.
  if brains_request account "$BRAINS_URL_INGEST" --max-time 5 \
       -X POST -H "Content-Type: application/json" --data-binary '{"probe":true}'; then
    _unsent_learn_account
    return
  fi
  [ "${BRAINS_HTTP_CODE:-}" = "400" ] || return 1
  _unsent_no_account
}

_account_main() {
  local at waits last found
  # shellcheck source=lib/brains-credential.sh
  . "$HOOK_DIR/lib/brains-credential.sh" || return 0
  # shellcheck source=lib/brains-unsent.sh
  . "$HOOK_DIR/lib/brains-unsent.sh" || return 0
  BASE="${CLAUDE_PLUGIN_OPTION_ENDPOINT:-${BRAINS_ENDPOINT:-https://mcp.mybrains.ai}}"
  BASE="${BASE%/}"
  BRAINS_CRED_CLIENT="claude"
  brains_resolve_endpoints "$BASE"
  # A machine where the plugin never used a sign-in does not start to read it here.
  [ "$MODE" != "tool" ] || [ -d "$(unsent_dir)/acct" ] || return 0
  _brains_cfg_suffix="account.$RANDOM"
  trap 'brains_cred_release' EXIT
  waits="$ACCOUNT_LOOKS"; [ "$MODE" != "start" ] || waits="$ACCOUNT_LOOKS_START"
  last=0
  for at in $waits; do
    _account_wait $((at - last)) || return 0
    # Tools can come in many groups, so after a failed read they wait for a prompt, a reply or
    # a session start that could read the sign-in.
    [ "$MODE" != "tool" ] || [ ! -e "$(unsent_dir)/.look-off" ] || return 0
    last="$at"
    _account_look; found="$?"
    brains_cred_release   # no copy of the sign-in stays on disk during the next wait
    case "$found" in
      0) [ "$MODE" = "start" ] || return 0 ;;
      2) return 0 ;;
    esac
  done
}

( _account_main ) </dev/null >/dev/null 2>&1 &
exit 0
