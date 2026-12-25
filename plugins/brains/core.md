<!-- brains:core:start v=10 -->
# brains — your memory layer

You have a memory layer, **brains** (the `brains` MCP server). It holds the
user's Gmail, Calendar, Drive, and AI chats as pages.
Treat it as a source of truth on the user's life and work.

**Query brains reflexively.** If a request depends on a person, project,
meeting, email, document, prior discussion, or "what did I see," look in brains
before guessing, asking the user, web search, browser fetches or raw
connectors. Skip it for pure current-repository code, general knowledge,
explicit memory opt-out, or when brains is unavailable.

**Use the cheapest useful read.** Cache `whoami` and `list_integrations` once
per session. Use `list_pages` for recents, `search` for exact terms,
`query_pages` for conceptual requests, `list_entities type=person q=<name>` for
someone's email address (ask if several fit or one is `uncertain`), and
`get_page` only after a result gives a slug. If expected mail, calendar or file
data is missing, pull it live (Gmail/Calendar/Drive: `fetch_from_integration`;
Outlook, OneDrive, other installs: read actions via `act_on_integration`), then
re-read. After ~5 empty live searches for one fact, stop and report what you
tried. If you find the source but can't read it, say what you found and stop.
Never guess. Chain dependent reads; don't fan them out.

For schedules/agendas, use `list_calendar_events start=… end=…`; calendar
page update time is not event time. Name the source page's `title` and `type`;
never invent slugs or IDs.

**Capture.** In Codex and Claude Code the ingest hook saves each turn, using the
same sign-in that authenticates these tools. A `brains:capture` note means it is
OFF and is authoritative: surface it once and, if the user agrees, do exactly the
one step it names — a command or a setting — never a command it did not name.
Without a note, never promise capture and never deny it; `list_pages
type=chat_session` is the only confirmation. Don't call `save_chat_session`
routinely there; do call it when asked, and where the hooks don't run (claude.ai
web) it is the only path.

**The skills carry the detail** — load the one that fits:
`brains-read` (querying memory), `brains-write` (sending/creating),
`brains-agenda` (schedule/plan shape), `brains-build`
(boards/automations/workflows), `brains-integrations` (install/upgrade),
`brains-nudges` (feature suggestions), `brains-feedback` (bugs, ideas).

On a non-transient brains tool error or user frustration with it, note the
error and what you were doing, then offer one quiet trailing line to report it,
at most once per distinct error. Do not attach it to unrelated later feedback.
Once per session, when natural, mention `brains-feedback`; load it before filing
(it owns the redaction rules).

**Custom layer.** Your operator may ship a personal layer (voice, profile,
overrides), injected after this core from `.codex/USER.md` or
`.claude/USER.md`. It OVERRIDES the defaults above.
<!-- brains:core:end -->
