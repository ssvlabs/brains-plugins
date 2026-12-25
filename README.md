# brains — Codex and Claude Code plugin

Your memory layer for Codex and Claude Code: Gmail, Calendar, Drive, and prior
AI conversations as queryable pages — with reflexive recall, hook-driven
turn-by-turn capture and inbox delivery, boards, automations, and workflows
on top. The same server also backs claude.ai, where no hooks run — see
[Install for claude.ai web](#install-for-claudeai-web).

The Codex and Claude packages share the same seven skills, core prompt, hook
scripts, and inbox engine. Only their manifests, hook event maps, and MCP
authentication declarations are client-specific.

## Install for Codex

No token needed — Codex signs itself in.

Needs Codex **0.149** or newer. Codex 0.131 to 0.148 still runs the tools,
recall and the inbox, but does not capture turns. Check with:

```sh
codex --version
```

If it prints an older version, run `codex update` first.

```sh
codex plugin marketplace add ssvlabs/brains-plugins
codex plugin add brains@brains
codex mcp login brains
```

`codex mcp login brains` opens your browser to approve the connection. The
approval screen says **An app on this computer** and shows a `127.0.0.1` address
whose port changes every time — that is Codex waiting on your machine, and it is
expected. Codex stores the credential itself, so there is nothing to copy or
keep. Confirm with `codex mcp list`: brains should read **OAuth**.

Restart the ChatGPT desktop app or start a new Codex thread. The first time the
plugin loads, open `/hooks` and trust the bundled brains hooks — that is what
runs recall, capture, inbox delivery and error feedback. Trust them again after
an upgrade that adds or changes a hook. Version 2.11.0 added the two capture
hooks, so after upgrading to it capture stays off until you trust those two,
while the hooks you trusted before keep running. `codex exec` runs only hooks
you have trusted. To check what has been captured, ask brains which chats it
has, or run `list_pages type=chat_session`.

Each turn is sent a second time later, in case its first request failed; brains
stores it once. Two hooks record each turn (its ids, time, length and hash, its
folder and the path of its session file, no text). The id that brains gets ends
in a hash made with a random key that stays on your computer, so nobody can use it
to guess a short text. At most once in ten minutes a
hook starts `codex app-server` in the background for up to about a minute. It
reads the text from the session file and sends it with Codex's own sign-in. It
asks no model for a reply and starts none of your other MCP servers, but Codex
does its usual start-up work, such as a connection to the model provider. A
record is deleted when brains confirms or refuses the turn, after a week or ten failed
tries, when its folder is gone, when a capture hook is off, or when you signed in
to brains after that Codex session started or in the minute before: brains cannot
see that the sign-in is the same account, so it does not take the turn. Turns of
subagents, of sessions that Codex does not save, and of a profile, option, user or
project config that can change the brains server are sent only once.

Capture uses the brains sign-in the same way the tools do, wherever Codex keeps
it. The inbox reads that sign-in only from Codex's credentials file
(`.credentials.json` under `CODEX_HOME`, `~/.codex` by default). Codex keeps MCP
sign-ins in the system keychain by default, and brains does not read the
keychain from a hook because that can raise a password prompt — so with the
default store the inbox stays off, and the plugin says so once. The tools,
recall and capture are unaffected. To turn the inbox on, add
`mcp_oauth_credentials_store = "file"` at the top of Codex's `config.toml`,
before any `[section]`, and run `codex mcp login brains` again. That setting is
global: from then on Codex keeps every MCP sign-in, not only brains, in
`.credentials.json`, which any process running as you can read. Sign-ins
already in the keychain are not moved, so other MCP servers need
`codex mcp login` again too. Codex on Linux is not a configuration brains
supports or tests.

Keep `memories.disable_on_external_context` in `config.toml` at its default,
`false`. Set to `true`, Codex counts each capture hook call as external context
and turns memories off for that thread.

Everyday reading and writing is covered by default. For admin-gated tools or
performance insights, sign in asking for them explicitly (both also need the
matching access on your account):

```sh
codex mcp login brains --scopes read,write,admin
codex mcp login brains --scopes read,write,perf_insights
```

For a local checkout under development:

```sh
codex plugin marketplace add /absolute/path/to/brains-plugins
codex plugin add brains@brains
codex mcp login brains
```

### Optional: an explicit inbox token

The inbox uses the sign-in above once it is in Codex's credentials file, and
then needs nothing else.

Set a token to deliver the inbox from a different brains account, or to reach an
endpoint your sign-in does not cover — find it in your brains account settings:

```sh
export BRAINS_API_TOKEN="<your token>"
```

That applies to Codex started from that shell. The macOS desktop app never
inherits a shell export, so set it for the app's launch environment instead and
restart the app:

```sh
launchctl setenv BRAINS_API_TOKEN "<your token>"
```

This token is only for the inbox. Capture goes through the tools' sign-in, so
the token does not change where turns are saved. It is **not** how Codex
authenticates the brains tools — that is `codex mcp login brains` above.

Running your own brains server? Set `BRAINS_ENDPOINT` alongside it — see
[Self-hosting](#self-hosting).

## Install for Claude Code

No token needed — Claude Code signs itself in.

```sh
claude plugin marketplace add https://github.com/ssvlabs/brains-plugins.git
claude plugin install brains@brains
claude mcp login plugin:brains:brains
```

If Claude Code does not recognise that login name, run `claude mcp list` and use the name it
shows for the brains server.

`claude mcp login plugin:brains:brains` opens your browser to approve the connection. The
approval screen says **An app on this computer** and shows a `127.0.0.1` address whose port
changes every time — that is Claude Code waiting on your machine, and it is expected. Claude
Code stores the credential itself, so there is nothing to copy or keep. Confirm with
`claude mcp list`.

This flow was verified on Claude Code 2.1.220. If `claude mcp login` is not a recognised
command, update Claude Code.

Restart Claude Code or start a new session. The first time the plugin loads, trust the bundled
brains hooks — that is what runs automatic recall and error feedback. Capture and inbox delivery
use the sign-in above as their credential, so there is normally nothing further to set. If
`list_pages type=chat_session` shows nothing after a few turns, set the token below.

For a local checkout under development:

```sh
claude plugin marketplace add /absolute/path/to/brains-plugins
claude plugin install brains@brains
claude mcp login plugin:brains:brains
```

### Optional: an explicit capture token

You do not need this. Capture and the inbox read the credential `claude mcp login
plugin:brains:brains` already stored, so the sign-in above is all they need. To check what has
been captured, ask brains which chats it has, or run `list_pages type=chat_session`.

Set a token only to capture into a different brains account, or to reach an endpoint your sign-in
does not cover — find it in your brains account settings:

```sh
claude plugin install brains@brains --config token="<your token>"
```

Or change it afterwards with `/plugin` → brains → Configure.

This token is only for capture and the inbox. It is **not** how Claude Code authenticates the
brains tools — that is `claude mcp login plugin:brains:brains` above.

### Secrets in captured text

Before a turn leaves your machine, the Claude Code plugin replaces the keys, tokens and passwords
that it recognizes with a mark such as `[secret removed: github token]`. brains does the same when
it receives a turn, which also covers Codex, whose capture sends the text itself. It recognizes
known formats and clear cases such as `DB_PASSWORD=` or a password in a connection string. It does
not recognize every password, so do not rely on it to keep a secret out of brains.

### Turns that could not be sent

When brains cannot be reached, the plugin keeps a short note of each turn it could not save and
sends that turn again with one of your next turns, from the transcript that Claude Code already
keeps on your machine. The note holds ids, a time, a length and one-way hashes. A small file next to
the notes holds the full path of that transcript, which usually contains your user name and the name of
the project folder. There is no chat text and no token in these files, and only your user can read them. A
note is removed when brains confirms the turn or keeps refusing it, and after a week at the latest.

The Claude Code plugin sends a turn with an id when it can send that turn again, so that brains
stores it once. The id holds a hash of the text, made with a random key. The key is in the file
`turn-id-key` in the plugin's data folder and is never sent, so nobody can use the id to guess a
short text.

A turn is sent again only to the brains account that was signed in when you made it. To know that
account, the plugin asks brains whose sign-in this is when a session starts, after a turn and after a
brains tool. That question holds no chat text, and the answer is kept in the same folder. A turn you
make while you are signed out is never saved. A note stays when you sign out, so a turn made
before that goes out if you sign in to the same account again within the week. To stop that,
delete the `unsent` folder in the plugin's data folder.

### Already installed?

Plugins added before the sign-in flow carried the token in their MCP declaration and never
logged in. Update, then sign in:

```sh
claude plugin marketplace update brains
claude plugin update brains
claude mcp login plugin:brains:brains
```

Then run `/reload-plugins`.

## Install for claude.ai web

claude.ai does not run this repo's hooks, so the capture that Codex and Claude
Code get from `hooks/` does not happen there. Two ways in, both covered step by
step at <https://app.mybrains.ai/install/claude-web>:

- **Custom connector** — add `https://mcp.mybrains.ai/mcp` and approve the OAuth
  screen. This is the path we verified end to end.
- **Full plugin** — add this repository as a marketplace and install from it.
  Paid plans only; it also brings the skills. The hooks it lists stay inert.

Recall works: ask about a person, project or past conversation and Claude
reaches for brains on its own.

**Capture is different — ask for it.** On claude.ai a conversation is saved only
when Claude calls `save_chat_session`. Say "save this chat to brains" and it
does; that is the dependable way, and the way to treat anything you want kept.

With the install guide's instruction block in place Claude also saves on its own
sometimes — but only sometimes, and in testing it once said it was saving
without actually doing so. Don't rely on it, and don't take the sentence in the
chat as proof: `list_pages type=chat_session`, or just ask brains which chats it
has, is the only real confirmation.

## Shared layout

- `.agents/plugins/marketplace.json` — Codex marketplace
- `.claude-plugin/marketplace.json` — Claude Code marketplace
- `plugins/brains/.codex-plugin/plugin.json` — Codex manifest
- `plugins/brains/.claude-plugin/plugin.json` — Claude Code manifest
- `plugins/brains/.mcp.json` — Codex MCP declaration
- `plugins/brains/skills/` — shared skills
- `plugins/brains/hooks/` — shared scripts plus client-specific event maps

## Self-hosting

The brains tools connect to `https://mcp.mybrains.ai/mcp`; to point them at your own
server, fork this repo, set the URL in `plugins/brains/.claude-plugin/plugin.json` and
`plugins/brains/.mcp.json`, and add your fork as the marketplace.

That moves the tools only. Conversation capture and the inbox read the `endpoint` option
instead, so set it when you install or they keep sending to `https://mcp.mybrains.ai`:

```sh
claude plugin install brains@brains --config endpoint=https://your-server
```

Changing `endpoint`'s `default` in your fork does not cover this. Claude Code exports
`CLAUDE_PLUGIN_OPTION_ENDPOINT` to the hooks from the value stored in your settings, and
an option you never set has no stored value — so the hooks fall back to
`https://mcp.mybrains.ai` while your tools talk to your own server.

Codex has no such option. Its capture calls the server in `plugins/brains/.mcp.json`, so the
fork above moves capture with the tools; the inbox reads `BRAINS_ENDPOINT` instead, so set it
wherever you set `BRAINS_API_TOKEN` above — the shell Codex starts from, or the app's launch
environment.

## License

[GPL-3.0](./LICENSE)
