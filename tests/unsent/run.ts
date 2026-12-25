#!/usr/bin/env bun
// Contract test for turns the server has not confirmed (plugins/brains/hooks/lib/brains-unsent.sh).
//
// Drives the REAL brains-turn.sh with real curl against a server that behaves like the real one:
// a turn id is stored once per account and session, and without turn ids only a repeat of the last
// stored turn is recognised. Each case owns its server, state directory and transcript, so the
// cases run at the same time. Nothing here can reach a real endpoint or read a real keychain.
//
// Run:   bun run tests/unsent/run.ts [name filter]
// BRAINS_TEST_HOOKS=<dir> runs another copy of the hooks, for example an older version.
// BRAINS_TEST_BASH=<path> runs them with another bash.

import "../no-banners.ts";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SHIPPED = process.env.BRAINS_TEST_HOOKS ?? resolve(import.meta.dir, "..", "..", "plugins", "brains", "hooks");
const BASH = process.env.BRAINS_TEST_BASH ?? "bash";
const root = mkdtempSync(join(tmpdir(), "brains-unsent-"));
// The cases run a copy whose two real waits are shorter; nothing else differs.
const HOOKS = join(root, "brains", "hooks");
cpSync(join(SHIPPED, ".."), join(root, "brains"), { recursive: true });
if (!process.env.BRAINS_TEST_HOOKS) {
  const file = join(HOOKS, "brains-turn.sh");
  let source = readFileSync(file, "utf8");
  for (const [real, short] of [['--max-time "${2:-20}" ', '--max-time "${2:-4}" '], ["  sleep 6\n", "  sleep 3\n"]]) {
    if (source.split(real).length !== 2) throw new Error(`the wait ${JSON.stringify(real)} moved; update this suite`);
    source = source.replace(real, short);
  }
  writeFileSync(file, source);
  const account = join(HOOKS, "brains-account.sh");
  source = existsSync(account) ? readFileSync(account, "utf8") : "";
  for (const [real, short] of [["ACCOUNT_LOOKS_START=\"3 12 30\"", "ACCOUNT_LOOKS_START=\"1 4 8\""], ["ACCOUNT_LOOKS=\"6 20\"", "ACCOUNT_LOOKS=\"6 8\""]]) {
    if (source.split(real).length !== 2) throw new Error(`the wait ${JSON.stringify(real)} moved; update this suite`);
    source = source.replace(real, short);
  }
  writeFileSync(account, source, { mode: 0o755 });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Turn = { session: string; role: string; content: string; id?: string; ts?: string };
type Answer = "ok" | "slow" | "stall" | "hang" | "portal" | "store-then-stall" | "long" | "long-403" | number;

class Rig {
  dir: string; state: string; store: string;
  stored: Record<string, Turn[]> = {};      // account -> turns, in stored order
  requests: { auth: string; body: any; answer: Answer }[] = [];
  accounts: Record<string, string> = {};    // token -> account
  expired = new Set<string>();
  knowsIds = true;
  answer: (body: any) => Answer = () => "ok";
  probes = 0;
  probe: (n: number) => "ok" | "slow" | "portal" | number = () => "ok";
  forbidden = new Set<string>();            // tokens that may not write
  deletedAt?: string;                       // when the user deleted the chat permanently
  private open: Record<string, number> = {};
  overlaps = 0;                             // turns of one session that were in progress together
  problems: string[] = [];
  hooks = HOOKS;
  private server?: ReturnType<typeof Bun.serve>;
  private closed?: ReturnType<typeof Bun.listen>;
  port = 0;
  private prompts = 0;

  constructor(name: string) {
    this.dir = join(root, name);
    this.state = join(this.dir, "state");
    this.store = join(this.dir, "store.json");
    mkdirSync(this.state, { recursive: true });
    this.up();
    this.signIn("tok-a1", "alice");
  }
  up() {
    this.closed?.stop(true); this.closed = undefined;
    this.server = Bun.serve({ port: this.port, hostname: "127.0.0.1", idleTimeout: 60, fetch: (r) => this.handle(r) });
    this.port = this.server.port!;
  }
  // Offline: each connection is closed at once. The port stays in use, because another
  // case could take a free one.
  async down() {
    await this.server?.stop(true); this.server = undefined;
    this.closed ??= Bun.listen({ port: this.port, hostname: "127.0.0.1", socket: { open(s) { s.terminate(); }, data() {} } });
  }
  signIn(token: string, account?: string) {
    if (account) this.accounts[token] = account;
    writeFileSync(this.store, JSON.stringify(token === "" ? { mcpOAuth: {} } : {
      mcpOAuth: { "plugin:brains:brains|h": { accessToken: token, serverUrl: `http://127.0.0.1:${this.port}/mcp`, serverName: "plugin:brains:brains" } },
    }));
  }
  private async handle(req: Request): Promise<Response> {
    if (new URL(req.url).pathname !== "/ingest/claude") return Response.json({ actions: [] });
    const token = (req.headers.get("authorization") ?? "").replace("Bearer ", "");
    const body = await req.json() as any;
    if (this.expired.has(token)) {
      this.requests.push({ auth: token, body, answer: 401 });
      return Response.json({ error: "token expired" }, { status: 401 });
    }
    const account = this.accounts[token];
    if (!account) return Response.json({ error: "invalid token" }, { status: 401 });
    if (this.forbidden.has(token)) return Response.json({ error: "scope" }, { status: 403 });
    if (body.probe === true) {
      const answer = this.probe(++this.probes);
      if (typeof answer === "number") return Response.json({ error: "no" }, { status: answer });
      if (answer === "portal") return new Response("<html>Sign in to this network</html>");
      if (answer === "slow") await sleep(3_000);
    }
    if (this.knowsIds && body.probe === true) return Response.json({ ok: true, account: this.key(account) });
    if (!body.session_id || !body.content) return Response.json({ error: "session_id, role, content required" }, { status: 400 });
    const answer = this.answer(body);
    this.requests.push({ auth: token, body, answer });
    if (typeof answer === "number") return Response.json({ error: "no" }, { status: answer });
    if (answer === "portal") return new Response("<html>Sign in to this network</html>");
    if (answer === "slow") {
      const s = body.session_id;
      this.open[s] = (this.open[s] ?? 0) + 1;
      if (this.open[s] > 1) this.overlaps++;
      await sleep(1_500);
      this.open[s]--;
    }
    if (answer === "long-403") { await sleep(3_000); return Response.json({ error: "no" }, { status: 403 }); }
    if (answer === "hang") { await sleep(60_000); return new Response("late"); }
    if (answer === "stall") { await sleep(8_000); return new Response("late"); }
    const turns = (this.stored[account] ??= []);
    const id = this.knowsIds ? body.turn_id : undefined;
    const last = turns.filter((t) => t.session === body.session_id).at(-1);
    const ts = body.ts ?? new Date().toISOString();
    if (id && this.deletedAt && Date.parse(ts) <= Date.parse(this.deletedAt))
      return Response.json({ ok: true, page_id: 0, deduped: true, account: this.key(account) });
    const repeat = (id && turns.some((t) => t.session === body.session_id && t.id === id)) ||
      (last && !(id && last.id) && last.role === body.role && last.content === body.content &&
        Math.abs(Date.parse(ts) - Date.parse(last.ts!)) < 30_000);
    if (!repeat) turns.push({ session: body.session_id, role: body.role, content: body.content, id, ts });
    if (answer === "store-then-stall") { await sleep(8_000); }
    if (answer === "long") { await sleep(3_000); }
    return Response.json({ ok: true, page_id: 1, ...(repeat ? { deduped: true } : {}), ...(id ? { account: this.key(account) } : {}) });
  }
  key(account: string) { return Buffer.from(account.padEnd(16, "0")).toString("hex").slice(0, 32); }

  // The hooks of this case, with other values for the named limits.
  limits(values: Record<string, number>) {
    const file = join(this.dir, "brains", "hooks", "lib", "brains-unsent.sh");
    cpSync(join(HOOKS, ".."), join(this.dir, "brains"), { recursive: true });
    let source = readFileSync(file, "utf8");
    for (const [name, n] of Object.entries(values)) {
      if (source.match(new RegExp(`^${name}=[0-9]+`, "gm"))?.length !== 1) throw new Error(`${name} moved; update this suite`);
      source = source.replace(new RegExp(`^${name}=[0-9]+`, "m"), `${name}=${n}`);
    }
    writeFileSync(file, source);
    this.hooks = join(this.dir, "brains", "hooks");
  }
  // Hooks with this environment make their turns at a fixed time.
  at(time: string) {
    return this.before("jq", `case "$2" in "now "*) p="${Date.parse(time) / 1000 + 0.0005} \${2#now}"; shift 2; set -- -nr "$p" "$@" ;; esac`);
  }
  // The secret filter of this case. The cases run at the same time, so none may change the shared copy.
  filter() {
    if (this.hooks === HOOKS) throw new Error("call limits() before you change the filter");
    return join(this.hooks, "lib", "brains-secrets.jq");
  }
  // A command that runs before the real one, from a folder that comes first in PATH.
  before(command: string, script: string) {
    const bin = join(this.dir, "bin"), real = Bun.which(command)!;
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, command), `#!/bin/sh\n${script}\nexec ${real} "$@"\n`, { mode: 0o755 });
    return { PATH: `${bin}:${process.env.PATH}` };
  }
  lock(session: string) { return join(this.state, "unsent", "s", session, ".lock"); }
  async locked(session: string) {
    const pid = this.lock(session);
    for (let i = 0; i < 1200; i++) { if (existsSync(pid) && readFileSync(pid, "utf8").trim()) return pid; await sleep(25); }
    throw new Error("no hook took the lock");
  }
  // Writes a field of a record, and its time in seconds before now.
  edit(file: string, field: number, value: string, age = 0) {
    const v = readFileSync(file, "utf8").trimEnd().split("\t");
    v[field] = value;
    writeFileSync(file, v.join("\t") + "\n");
    utimesSync(file, Date.now() / 1000 - age, Date.now() / 1000 - age);
  }
  sent(content: string) { return this.requests.filter((q) => q.body.content === content).length; }

  transcript(session: string) { return join(this.dir, `${session}.jsonl`); }
  row(session: string, row: unknown) { appendFileSync(this.transcript(session), JSON.stringify(row) + "\n"); }
  hook(input: Record<string, unknown>, env: Record<string, string> = {}, script = "brains-turn.sh"): Promise<{ ms: number; out: string }> {
    const t0 = Date.now();
    return new Promise((done) => {
      const p = spawn(BASH, [join(this.hooks, script)], {
        env: {
          PATH: process.env.PATH!, HOME: this.dir, TMPDIR: this.dir,
          BRAINS_STATE_DIR: this.state, BRAINS_ENDPOINT: `http://127.0.0.1:${this.port}`,
          BRAINS_CLAUDE_CREDENTIALS_FILE: this.store, CODEX_HOME: join(this.dir, "no-codex"), ...env,
        },
      });
      let out = "";
      p.stdout.on("data", (d) => { out += d; });
      p.on("close", () => done({ ms: Date.now() - t0, out }));
      p.stdin.end(JSON.stringify(input));
    });
  }
  start(env?: Record<string, string>) { return this.hook({ session_id: "s", source: "startup" }, env, "brains-start.sh"); }
  brainsTool() { return this.hook({ session_id: "s", hook_event_name: "PostToolUse", tool_name: "mcp__plugin_brains_brains__search" }, {}, "brains-account.sh"); }
  // The background part has stored the account of this many sign-ins.
  async known(n: number, wait = 30_000) {
    const acct = join(this.state, "unsent", "acct");
    const count = () => existsSync(acct) ? readdirSync(acct).filter((f) => !f.startsWith(".") && readFileSync(join(acct, f), "utf8").length > 30).length : 0;
    for (const end = Date.now() + wait; count() < n && Date.now() < end; ) await sleep(50);
    return count();
  }
  // One prompt and its reply, with the rows the client writes for them.
  async user(session: string, text: string, o: { row?: unknown; env?: Record<string, string>; noId?: boolean } = {}) {
    const prompt_id = `00000000-0000-4000-8000-${String(++this.prompts).padStart(12, "0")}`;
    const r = await this.hook({ session_id: session, transcript_path: this.transcript(session), prompt: text, ...(o.noId ? {} : { prompt_id }) }, o.env);
    this.row(session, { type: "user", promptId: prompt_id, uuid: crypto.randomUUID(), message: { role: "user", content: o.row ?? text } });
    return { ...r, prompt_id };
  }
  async reply(session: string, prompt_id: string, text: string, o: { env?: Record<string, string> } = {}) {
    const id = crypto.randomUUID();
    this.row(session, { type: "assistant", message: { id: `m1-${id}`, content: [{ type: "text", text: "Let me look." }, { type: "tool_use", id: "t", name: "Bash", input: {} }] } });
    this.row(session, { type: "user", promptId: prompt_id, toolUseResult: {}, message: { role: "user", content: [{ type: "tool_result", content: "x" }] } });
    this.row(session, { type: "assistant", message: { id, content: [{ type: "text", text }] } });
    return this.hook({ session_id: session, transcript_path: this.transcript(session), prompt_id, last_assistant_message: text, stop_hook_active: false }, o.env);
  }
  async turn(session: string, n: number | string) {
    const { prompt_id } = await this.user(session, `question ${n}`);
    await this.idle();
    await this.reply(session, prompt_id, `answer ${n}`);
    await this.idle();
  }
  records(): string[] {
    const s = join(this.state, "unsent", "s");
    return existsSync(s) ? readdirSync(s).flatMap((d) => readdirSync(join(s, d)).filter((f) => /^[0-9]/.test(f)).map((f) => join(s, d, f))) : [];
  }
  log() { const p = join(this.state, "brains.log"); return existsSync(p) ? readFileSync(p, "utf8") : ""; }
  // The background part is over when no sender holds a lock or a credential copy.
  async idle(limit = 60_000) {
    const busy = () => {
      const tmp = join(this.state, "tmp"), s = join(this.state, "unsent", "s");
      return (existsSync(tmp) && readdirSync(tmp).some((d) => d.includes("lease") || d.includes("retry"))) ||
        (existsSync(s) && readdirSync(s).some((d) => existsSync(join(s, d, ".lock"))));
    };
    const end = Date.now() + limit;
    await sleep(60);
    while (Date.now() < end) { if (!busy()) { await sleep(60); if (!busy()) return; } await sleep(40); }
    this.problems.push("background work did not end");
  }
  // The server has refused a turn for its expired token, so the hook now waits for a renewal.
  async refused() { for (let i = 0; i < 400 && !this.requests.some((q) => q.answer === 401 && q.body.content); i++) await sleep(25); }
  texts(session: string, account = "alice") { return (this.stored[account] ?? []).filter((t) => t.session === session).map((t) => t.content); }
  check(name: string, ok: unknown, detail: unknown = "") { if (!ok) this.problems.push(`${name}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`); }
  same(name: string, got: unknown, want: unknown) { this.check(name, JSON.stringify(got) === JSON.stringify(want), { got, want }); }
}
const pair = (...n: (number | string)[]) => n.flatMap((i) => [`question ${i}`, `answer ${i}`]);

const cases: Record<string, (r: Rig) => Promise<void>> = {
  "offline for three turns loses none and keeps the order": async (r) => {
    await r.turn("s", 1); await r.turn("s", 2);
    await r.down();
    for (const n of [3, 4, 5]) await r.turn("s", n);
    r.same("nothing stored while offline", r.texts("s"), pair(1, 2));
    r.up();
    await r.turn("s", 6);
    r.same("all turns, once, in order", r.texts("s"), pair(1, 2, 3, 4, 5, 6));
    r.same("no record is left", r.records().length, 0);
    r.check("the late turns keep their own time", r.stored.alice.every((t, i, a) => i === 0 || a[i - 1].ts! <= t.ts!), r.stored.alice.map((t) => t.ts));
  },
  "a turn from the same second as a permanent delete of its chat is stored only when it is newer": async (r) => {
    const second = new Date(Date.now() - 5_000).toISOString().slice(0, 20);   // recent, because old records are dropped
    r.deletedAt = `${second}234Z`;
    await r.user("s", "before", { env: r.at(`${second}007Z`) }); await r.idle();
    await r.user("s", "after", { env: r.at(`${second}586Z`) }); await r.idle();
    r.same("stored", r.stored.alice, [{ session: "s", role: "user", content: "after", id: r.requests[1].body.turn_id, ts: `${second}586Z` }]);
    r.same("the time has three digits", r.requests[0].body.ts, `${second}007Z`);
    r.same("each was sent once, and no record is left", [r.requests.length, r.records().length], [2, 0]);
  },
  "a record of an earlier version, with a time in whole seconds, keeps its time and id": async (r) => {
    r.answer = () => "store-then-stall";
    await r.user("s", "question 1"); await r.idle();
    const [record] = r.records(), old = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    r.edit(record, 3, old);
    r.answer = () => "ok";
    await r.user("s", "question 2"); await r.idle();
    r.same("once", r.texts("s"), ["question 1", "question 2"]);
    const [first, second] = r.requests.filter((q) => q.body.content === "question 1").map((q) => q.body);
    r.same("the same id, and the time of the record", [second.turn_id, second.ts], [first.turn_id, old]);
  },
  "the current server, which knows no turn ids, also gets each turn once": async (r) => {
    r.knowsIds = false;
    await r.turn("s", 1);
    await r.down(); await r.turn("s", 2); r.up();
    let first = true;
    r.answer = () => { if (first) { first = false; return "store-then-stall"; } return "ok"; };
    await r.turn("s", 3);
    r.same("once and in order", r.texts("s"), pair(1, 2, 3));
  },
  "a timeout after the server stored the turn makes no duplicate": async (r) => {
    let n = 0;
    r.answer = () => (++n === 1 ? "store-then-stall" : "ok");
    await r.turn("s", 1); await r.turn("s", 2);
    r.same("once", r.texts("s"), pair(1, 2));
    r.same("the first turn was sent twice", r.requests.filter((q) => q.body.content === "question 1").length, 2);
  },
  "a sign-in that expired keeps the turn until it is renewed": async (r) => {
    await r.turn("s", 1);
    r.expired.add("tok-a1");
    const { prompt_id } = await r.user("s", "question 2");
    await r.idle();
    r.check("recorded as refused", r.log().includes("capture user: rejected status=401"), r.log());
    r.signIn("tok-a2", "alice");
    await r.reply("s", prompt_id, "answer 2"); await r.idle();
    r.same("sent with the new token", r.texts("s"), pair(1, 2));
  },
  "a sign-in renewed while the hook waits sends the turn in the same run": async (r) => {
    await r.turn("s", 0);
    r.expired.add("tok-a1");
    await r.user("s", "question 1");
    await r.refused(); r.signIn("tok-a2", "alice"); await r.idle();
    r.same("stored", r.texts("s"), [...pair(0), "question 1"]);
    r.check("logged as renewed", r.log().includes("capture user: ok after renewal"), r.log());
  },
  "another user who signs in while the hook waits for a renewal gets nothing": async (r) => {
    r.expired.add("tok-a1");
    await r.user("s", "question 1");
    await r.refused(); r.signIn("tok-b1", "bob"); await r.idle();
    await r.turn("s", 2);
    r.same("bob", r.texts("s", "bob"), pair(2));
    r.same("one record stays", r.records().length, 1);
    r.check("logged", r.log().includes("capture user: kept, the account"), r.log());
  },
  "a 200 answer that is not the server's keeps the turn": async (r) => {
    r.answer = () => "portal";
    await r.turn("s", 1);
    r.same("two records", r.records().length, 2);
    r.answer = () => "ok";
    await r.turn("s", 2);
    r.same("all", r.texts("s"), pair(1, 2));
  },
  "a row whose text is not what the hook was given is not sent": async (r) => {
    await r.down();
    await r.user("s", "question 1", { row: "question 1 and added text" }); await r.idle();
    r.up();
    for (const f of r.records()) utimesSync(f, Date.now() / 1000 - 120, Date.now() / 1000 - 120);
    await r.turn("s", 2);
    r.same("only the other turn", r.texts("s"), pair(2));
    r.check("logged", r.log().includes("dropped, not in the transcript"), r.log());
  },
  "the current server never gets a turn after a later one": async (r) => {
    r.knowsIds = false;
    r.answer = (b) => (b.content === "question 1" ? "store-then-stall" : "ok");
    await r.user("s", "question 1"); await r.idle();
    r.answer = (b) => (b.content === "question 1" ? 500 : "ok");
    for (const n of [2, 3, 4, 5, 6, 7]) await r.turn("s", n);
    r.answer = () => "ok";
    await r.turn("s", 8);
    r.same("once and in order", r.texts("s"), ["question 1", ...pair(2, 3, 4, 5, 6, 7, 8)]);
  },
  "a reply with white space around it is found, and is sent as the hook had it": async (r) => {
    await r.down();
    const { prompt_id } = await r.user("s", "  question 1\n");
    r.row("s", { type: "assistant", message: { id: "w", content: [{ type: "text", text: "\n\n answer 1 \n" }] } });
    await r.hook({ session_id: "s", transcript_path: r.transcript("s"), prompt_id, last_assistant_message: "answer 1" });
    await r.idle(); r.up();
    await r.turn("s", 2);
    r.same("all", r.texts("s"), ["  question 1", "answer 1", ...pair(2)]);
  },
  "a transcript that moved during the session still gives the older turns": async (r) => {
    await r.down(); await r.turn("s", 1);
    const moved = join(r.dir, "moved.jsonl");
    await r.hook({ session_id: "s", transcript_path: moved, prompt_id: "44444444-0000-4000-8000-000000000000", prompt: "question 2" });
    await r.idle(); r.up();
    writeFileSync(moved, JSON.stringify({ type: "user", promptId: "44444444-0000-4000-8000-000000000000", message: { role: "user", content: "question 2" } }) + "\n");
    await r.turn("s", 3);
    r.same("all", r.texts("s"), [...pair(1), "question 2", ...pair(3)]);
  },
  "a machine with sha256sum and no shasum also keeps the turns": async (r) => {
    const bin = join(r.dir, "bin");
    mkdirSync(bin);
    for (const dir of process.env.PATH!.split(":").reverse()) {
      if (existsSync(dir)) for (const f of readdirSync(dir)) if (f !== "shasum" && f !== "sha256sum") { rmSync(join(bin, f), { force: true }); symlinkSync(join(dir, f), join(bin, f)); }
    }
    writeFileSync(join(bin, "sha256sum"), "#!/bin/sh\nexec openssl dgst -sha256 -r\n", { mode: 0o755 });
    const env = { PATH: bin };
    await r.down(); await r.user("s", "question 1", { env }); await r.idle(); r.up();
    await r.user("s", "question 2", { env }); await r.idle();
    r.same("both", r.texts("s"), ["question 1", "question 2"]);
  },
  "a link in place of a record folder is not followed": async (r) => {
    const other = join(r.dir, "other");
    mkdirSync(other); writeFileSync(join(other, "1-mine"), "keep"); writeFileSync(join(other, "transcript-1"), "keep");
    mkdirSync(join(r.state, "unsent", "s"), { recursive: true });
    symlinkSync(other, join(r.state, "unsent", "s", "s")); symlinkSync(other, join(r.state, "unsent", "s", "t"));
    await r.turn("s", 1);
    r.same("the files", readdirSync(other).map((f) => readFileSync(join(other, f), "utf8")), ["keep", "keep"]);
    r.same("each turn is still sent once", r.requests.length, 2);
  },
  "a turn the server always refuses is given up, and the others arrive": async (r) => {
    r.answer = (b) => (b.content === "question 1" ? 400 : "ok");
    for (const n of [1, 2, 3]) await r.turn("s", n);
    r.same("all others", r.texts("s"), pair(1, 2, 3).slice(1));
    r.same("three tries", r.requests.filter((q) => q.body.content === "question 1").length, 3);
    r.same("no record is left", r.records().length, 0);
    r.check("logged", r.log().includes("dropped after 3 refusals status=400"), r.log());
  },
  "a 429 answer keeps the turn, with one request for each hook": async (r) => {
    r.answer = () => 429;
    for (const n of [1, 2, 3, 4]) await r.turn("s", n);
    r.same("one request for each hook", r.requests.length, 8);
    r.answer = () => "ok";
    await r.turn("s", 5);
    r.same("all arrive", r.texts("s"), pair(1, 2, 3, 4, 5));
  },
  "a sign-in file that is slow to read once does not lose the turn": async (r) => {
    const bin = join(r.dir, "bin"), slow = join(r.dir, "slow");
    mkdirSync(bin); writeFileSync(slow, "");
    writeFileSync(join(bin, "cat"), `#!/bin/sh\ncase "$*" in *store.json*) [ -f "${slow}" ] && { rm -f "${slow}"; sleep 5; } ;; esac\nexec /bin/cat "$@"\n`, { mode: 0o755 });
    await r.user("s", "question 1", { env: { PATH: `${bin}:${process.env.PATH}` } }); await r.idle();
    r.check("the read was slow", !existsSync(slow));
    r.same("stored", r.texts("s"), ["question 1"]);
    const left = spawnSync("grep", ["-rl", "Authorization", r.dir], { encoding: "utf8" }).stdout;
    r.same("no request file with the token stays", left, "");
  },
  "a sign-in that takes too long to find once does not lose the turn": async (r) => {
    const once = join(r.dir, "once");
    const env = r.before("jq", `case "$*" in *mcpOAuth*to_entries*) mkdir "${once}" 2>/dev/null && sleep 4 ;; esac`);
    await r.user("s", "question 1", { env }); await r.idle();
    r.check("the search was slow", existsSync(once));
    r.same("stored", r.texts("s"), ["question 1"]);
  },
  "a keychain that is slow is read only once, and the log says that the turn was not sent": async (r) => {
    const bin = join(r.dir, "bin"), reads = join(r.dir, "reads");
    mkdirSync(bin);
    writeFileSync(join(bin, "security"), `#!/bin/sh\necho x >>"${reads}"\nsleep 5\n`, { mode: 0o755 });
    await r.user("s", "question 1", { env: { PATH: `${bin}:${process.env.PATH}`, BRAINS_CLAUDE_CREDENTIALS_FILE: "" } }); await r.idle();
    r.same("one read", readFileSync(reads, "utf8"), "x\n");
    r.check("logged", r.log().includes("capture: not sent, sign-in indeterminate"), r.log());
  },
  "one refusal after other failures does not drop the turn": async (r) => {
    let n = 0;
    r.answer = () => (++n <= 3 ? 503 : n === 4 ? 400 : "ok");
    for (const t of [1, 2, 3]) await r.turn("s", t);
    r.same("all", r.texts("s"), pair(1, 2, 3));
  },
  "a long run of spaces does not make the hook slow": async (r) => {
    const text = `a${" ".repeat(200_000)}b`;
    r.check("under 15 seconds", (await r.user("s", text)).ms < 15_000); await r.idle();
    r.check("stored whole", r.texts("s")[0] === text, r.texts("s")[0]?.length);
  },
  "a turn that always fails with a 500 does not hold back the others for ever": async (r) => {
    r.answer = (b) => (b.content === "question 1" ? 500 : "ok");
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) await r.turn("s", n);
    r.same("all others", r.texts("s"), pair(1, 2, 3, 4, 5, 6, 7, 8, 9, 10).slice(1));
    r.same("no record is left", r.records().length, 0);
  },
  "a long outage with 500 answers loses none": async (r) => {
    r.answer = () => 500;
    for (let n = 1; n <= 7; n++) await r.turn("s", n);
    r.check("at most two requests for each hook", r.requests.length <= 28, r.requests.length);
    r.answer = () => "ok";
    await r.turn("s", 8);
    r.same("all arrive in order", r.texts("s"), pair(1, 2, 3, 4, 5, 6, 7, 8));
  },
  "two turns next to each other that always fail do not hold back the others": async (r) => {
    r.answer = (b) => (/^(question|answer) 1$/.test(b.content) ? 500 : "ok");
    const all = Array.from({ length: 15 }, (_, i) => i + 1);
    for (const n of all) await r.turn("s", n);
    r.same("all others", r.texts("s"), pair(...all).slice(2));
    r.same("no record is left", r.records().length, 0);
  },
  "four turns next to each other that always time out do not hold back the others": async (r) => {
    await r.turn("s", 0);
    await r.down(); await r.turn("s", 1); await r.turn("s", 2); r.up();
    for (const f of r.records()) r.edit(f, 5, "500");
    r.answer = (b) => (/^(question|answer) [12]$/.test(b.content) ? "stall" : "ok");
    for (const n of [3, 4]) await r.turn("s", n);
    r.same("the later turns", r.texts("s"), pair(0, 3, 4));
  },
  "a good turn behind four that always fail in a closed session is soon sent": async (r) => {
    await r.turn("s", 0);
    await r.down();
    for (const n of [1, 2, 3, 4, 5]) { await r.user("closed", `question ${n}`); await r.idle(); }
    r.up();
    for (const f of r.records().sort().slice(0, 4)) r.edit(f, 5, "5");
    r.answer = (b) => (/^question [1-4]$/.test(b.content) ? 500 : "ok");
    const args = join(r.dir, "args"), env = r.before("curl", `echo "$*" >>"${args}"`);
    for (let n = 1; n <= 5; n++) {
      for (const f of r.records()) utimesSync(f, Date.now() / 1000 - 7200, Date.now() / 1000 - 7200);
      await r.user("s", `later ${n}`, { env }); await r.idle();
    }
    r.same("stored", r.texts("closed"), ["question 5"]);
    r.check("two failures at most in each run", r.requests.filter((q) => q.answer === 500).length <= 10, r.requests.length);
    r.check("each turn gets the full time", !/--max-time 5 /.test(readFileSync(args, "utf8")), readFileSync(args, "utf8"));
  },
  "a turn that gets 403 is given up when the sign-in itself is good": async (r) => {
    await r.down(); await r.turn("closed", 0); r.up();
    r.answer = (b) => (b.content === "question 1" ? 403 : "ok");
    for (const n of [1, 2, 3]) await r.turn("s", n);
    r.same("all others", r.texts("s"), pair(1, 2, 3).slice(1));
    r.same("three tries", r.sent("question 1"), 3);
    r.same("the closed session", r.texts("closed"), pair(0));
    r.same("no record is left", r.records().length, 0);
  },
  "the current server also gives up a turn that gets 403": async (r) => {
    r.knowsIds = false;
    r.answer = (b) => (b.content === "question 1" ? 403 : "ok");
    for (const n of [1, 2, 3]) await r.turn("s", n);
    r.same("all others", r.texts("s"), pair(1, 2, 3).slice(1));
  },
  "a sign-in that may not write keeps each turn": async (r) => {
    r.forbidden.add("tok-a1");
    for (const n of [1, 2, 3]) await r.turn("s", n);
    r.same("all records stay", r.records().length, 6);
    r.check("logged as refused", r.log().includes("capture user: rejected status=403"), r.log());
    r.forbidden.clear();
    await r.turn("s", 4);
    r.same("all arrive", r.texts("s"), pair(1, 2, 3, 4));
  },
  "a 403 keeps the turn when the sign-in cannot be checked": async (r) => {
    r.answer = () => 403; r.probe = () => 503;
    for (const n of [1, 2, 3]) await r.turn("s", n);
    r.same("all records stay", r.records().length, 6);
    r.answer = () => "ok"; r.probe = () => "ok";
    await r.turn("s", 4);
    r.same("all arrive", r.texts("s"), pair(1, 2, 3, 4));
  },
  "two hooks of one session never send at the same time": async (r) => {
    // In Ubuntu 26.04 two processes at once can both "make" a folder. Here each one does.
    const env = r.before("mkdir", `${Bun.which("mkdir")} "$@" 2>/dev/null && exit 0; for last; do :; done; [ -d "$last" ]; exit`);
    r.answer = () => "slow";
    const first = r.user("s", "question 1", { env });
    r.same("the lock file is for the user only", (statSync(await r.locked("s")).mode & 0o777).toString(8), "600");
    await r.reply("s", (await first).prompt_id, "answer 1", { env });
    await r.user("s", "question 2", { env });
    await r.idle();
    r.same("no overlap", r.overlaps, 0);
    r.same("once and in order", r.texts("s"), ["question 1", "answer 1", "question 2"]);
    r.same("one request for each turn", r.requests.length, 3);
  },
  "two hooks that find the lock of a killed one do not both take it": async (r) => {
    await r.turn("s", 0);
    const dead = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout;
    writeFileSync(r.lock("s"), dead);
    // The first hook that removes the old lock is slow to do so.
    const env = r.before("rm", `case "$*" in */unsent/*/.lock) mkdir "${r.dir}/first" 2>/dev/null && sleep 3 ;; esac`);
    r.answer = () => "slow";
    const { prompt_id } = await r.user("s", "question 1", { env });
    await r.reply("s", prompt_id, "answer 1", { env });
    await r.idle();
    r.check("the old lock was removed slowly", existsSync(join(r.dir, "first")));
    r.same("no overlap", r.overlaps, 0);
    r.same("once and in order", r.texts("s"), pair(0, 1));
  },
  "a hook that slept while it removed a dead lock does not remove a live one": async (r) => {
    await r.turn("s", 0);
    const dead = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout, lock = r.lock("s"), first = join(r.dir, "first");
    writeFileSync(lock, dead);
    const env = r.before("rm", `case "$*" in */unsent/*/.lock) mkdir "${first}" 2>/dev/null && { n=0; while [ ! -e "${first}/go" ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done; [ "$(cat "${lock}")" = "${dead.trim()}" ] || : >"${first}/live"; } ;; esac`);
    const { prompt_id } = await r.user("s", "question 1", { env });
    for (let i = 0; i < 400 && !existsSync(first); i++) await sleep(25);
    r.check("the hook sleeps", existsSync(`${lock}.take`));
    utimesSync(`${lock}.take`, Date.now() / 1000 - 600, Date.now() / 1000 - 600);
    await r.reply("s", prompt_id, "answer 1", { env });
    for (let i = 0; i < 240 && existsSync(lock) && readFileSync(lock, "utf8") === dead; i++) await sleep(25);
    writeFileSync(join(first, "go"), "");
    await sleep(500);
    await r.idle();
    r.check("it removed the dead lock", !existsSync(join(first, "live")));
    r.same("once and in order", r.texts("s"), pair(0, 1));
  },
  "a sender that was asleep keeps its lock": async (r) => {
    r.answer = () => "slow";
    const first = r.user("s", "question 1");
    await r.locked("s");
    const old = Date.now() / 1000 - 600;
    utimesSync(r.lock("s"), old, old);
    const { prompt_id } = await first;
    await r.reply("s", prompt_id, "answer 1"); await r.idle();
    r.same("no overlap", r.overlaps, 0);
    r.same("once and in order", r.texts("s"), pair(1));
  },
  "an old lock whose process id now belongs to another program is replaced": async (r) => {
    await r.turn("s", 0);
    const other = spawn("sleep", ["60"]);
    writeFileSync(r.lock("s"), `${other.pid}\n`);
    const old = Date.now() / 1000 - 600;
    utimesSync(r.lock("s"), old, old);
    await r.turn("s", 1);
    other.kill();
    r.same("all", r.texts("s"), pair(0, 1));
  },
  "an old lock is also replaced when no command can name its process": async (r) => {
    await r.turn("s", 0);
    const other = spawn("sleep", ["60"]);
    writeFileSync(r.lock("s"), `${other.pid}\n`);
    utimesSync(r.lock("s"), Date.now() / 1000 - 600, Date.now() / 1000 - 600);
    await r.user("s", "question 1", { env: r.before("ps", "exit 1") }); await r.idle();
    other.kill();
    r.same("all", r.texts("s"), [...pair(0), "question 1"]);
  },
  "an old lock without a process id is replaced": async (r) => {
    await r.turn("s", 0);
    const old = Date.now() / 1000 - 600;
    for (const l of [r.lock("s"), `${r.lock("s")}.take`]) { writeFileSync(l, ""); utimesSync(l, old, old); }
    await r.turn("s", 1);
    r.same("all", r.texts("s"), pair(0, 1));
  },
  "a hook removes only its own lock": async (r) => {
    r.answer = () => "slow";
    const first = r.user("s", "question 1");
    const pid = await r.locked("s");
    for (let i = 0; i < 1200 && !r.requests.length; i++) await sleep(25);
    writeFileSync(pid, `${process.pid}\n`);
    await first;
    for (let i = 0; i < 600 && !r.texts("s").length; i++) await sleep(50);
    await sleep(2_000);
    r.same("stored", r.texts("s"), ["question 1"]);
    r.same("the lock of the other one stays", existsSync(pid) && readFileSync(pid, "utf8"), `${process.pid}\n`);
    rmSync(r.lock("s"), { recursive: true, force: true });
  },
  "the last turn of a closed session that always fails is not sent by every hook": async (r) => {
    r.answer = (b) => (b.session_id === "closed" ? 500 : "ok");
    await r.user("closed", "question 1"); await r.idle();
    for (let n = 1; n <= 10; n++) await r.turn("s", n);
    r.check("few requests", r.sent("question 1") >= 5 && r.requests.filter((q) => q.body.session_id === "closed").length <= 7, r.requests.filter((q) => q.body.session_id === "closed").length);
    r.same("it stays", r.records().length, 1);
    const [f] = r.records(), later = Date.now() / 1000 - 7200;
    utimesSync(f, later, later);
    r.answer = () => "ok";
    await r.turn("s", 11);
    r.same("sent later", r.texts("closed"), ["question 1"]);
  },
  "a closed session also waits when its first turn is of another account": async (r) => {
    await r.down(); await r.user("closed", "question 1"); await r.idle(); await r.user("closed", "question 2"); await r.idle(); r.up();
    const [first, second] = r.records().sort();
    r.edit(first, 4, "0123456789abcdef"); r.edit(second, 5, "9");
    r.answer = (b) => (b.session_id === "closed" ? 500 : "ok");
    for (const n of [1, 2]) await r.turn("s", n);
    r.same("no request", r.requests.filter((q) => q.body.session_id === "closed").length, 0);
  },
  "a run that is out of time leaves the other closed sessions for the next": async (r) => {
    await r.turn("s", 0);
    await r.down();
    for (const s of ["c1", "c2", "c3"]) { await r.user(s, `question ${s}`); await r.idle(); }
    r.up();
    const times = () => ["c1", "c2", "c3"].map((s) => statSync(join(r.state, "unsent", "s", s)).mtimeMs);
    const before = times();
    r.limits({ UNSENT_RUN_SECONDS: 1 });   // the hook's own turn uses all of it
    r.answer = () => "slow";
    await r.user("s", "question 1"); await r.idle();
    r.same("their place in the line", times(), before);
  },
  "closed sessions that time out do not hold back the one after them": async (r) => {
    await r.down();
    for (const s of ["c1", "c2", "c3", "c4"]) { await r.user(s, `question ${s}`); await r.idle(); }
    r.up();
    r.answer = (b) => (/^c[123]$/.test(b.session_id) ? "stall" : "ok");
    for (const n of [1, 2]) await r.turn("s", n);
    r.same("the fourth session", r.texts("c4"), ["question c4"]);
  },
  "turns of a renewed sign-in that never stored one are sent with the next": async (r) => {
    await r.turn("s", 1);
    r.signIn("tok-a2", "alice");
    r.answer = () => 500;
    await r.turn("s", 2);
    r.signIn("tok-a3", "alice");
    r.answer = () => "ok";
    await r.turn("s", 3);
    r.same("all", r.texts("s"), pair(1, 2, 3));
  },
  "the current server is asked for the account once for each sign-in": async (r) => {
    r.knowsIds = false;
    for (const n of [1, 2]) await r.turn("s", n);
    // The look in the background can ask at the same time as the first turn.
    r.check("not for each turn", r.probes >= 1 && r.probes <= 2, r.probes);
    r.knowsIds = true;
    await r.turn("s", 3);
    await r.down(); await r.turn("s", 4); r.up();
    r.signIn("tok-a2", "alice");
    await r.turn("s", 5);
    r.same("the account is learned after an update of the server", r.texts("s"), pair(1, 2, 3, 4, 5));
  },
  "a sign-in in use for weeks keeps its account": async (r) => {
    await r.turn("s", 1);
    const acct = join(r.state, "unsent", "acct"), old = Date.now() / 1000 - 16 * 86400;
    for (const f of readdirSync(acct)) utimesSync(join(acct, f), old, old);
    await r.down(); await r.turn("s", 2); r.up();
    r.signIn("tok-a2", "alice");
    await r.turn("s", 3);
    r.same("all", r.texts("s"), pair(1, 2, 3));
  },
  "two sign-ins that match are read only once": async (r) => {
    const entry = (t: string) => ({ accessToken: t, serverUrl: `http://127.0.0.1:${r.port}/mcp`, serverName: "plugin:brains:brains" });
    writeFileSync(r.store, JSON.stringify({ mcpOAuth: { a: entry("tok-a1"), b: entry("tok-b1") } }));
    const reads = join(r.dir, "reads");
    await r.user("s", "question 1", { env: r.before("cat", `case "$*" in *store.json*) echo x >>"${reads}" ;; esac`) }); await r.idle();
    r.same("one read", readFileSync(reads, "utf8"), "x\n");
    r.same("nothing is sent", r.requests.length, 0);
  },
  "no turn is sent after the time limit of a run, also after a slow question": async (r) => {
    r.limits({ UNSENT_RUN_SECONDS: 3 });
    await r.turn("s", 1);
    await r.down(); await r.user("s", "question 2"); await r.idle(); r.up();
    r.signIn("tok-a2", "alice");
    // The first question for the account fails at once, and the one before the turn is slow.
    const from = r.probes;
    r.probe = (n) => (n === from + 1 ? 500 : "slow");
    const before = r.requests.length;
    await r.user("s", "question 3"); await r.idle();
    r.same("no request after the limit", r.requests.length, before);
    r.check("the question was asked", r.probes >= from + 2, r.probes - from);
    r.probe = () => "ok"; r.hooks = HOOKS;
    await r.user("s", "question 4"); await r.idle();
    r.same("all arrive", r.texts("s"), [...pair(1), "question 2", "question 3", "question 4"]);
  },
  "a question that a network page answers is not logged as a stored turn": async (r) => {
    await r.turn("s", 1);
    await r.down(); await r.user("s", "question 2"); await r.idle(); r.up();
    r.signIn("tok-a2", "alice");
    r.probe = () => "portal";
    await r.user("s", "question 3"); await r.idle();
    r.check("the log says so", /capture user: unconfirmed/.test(r.log()), r.log());
    r.probe = () => "ok";
    await r.user("s", "question 4"); await r.idle();
    r.same("all arrive", r.texts("s"), [...pair(1), "question 2", "question 3", "question 4"]);
  },
  "the server is not asked a question after the time limit of a run": async (r) => {
    r.knowsIds = false;
    await r.turn("s", 1);
    await r.down(); await r.user("s", "question 2"); await r.idle(); r.up();
    r.edit(r.records()[0], 5, "9");
    r.limits({ UNSENT_RUN_SECONDS: 3 });
    r.answer = () => "stall";
    const before = r.probes;
    await r.user("s", "question 3"); await r.idle();
    r.same("the turn was sent", r.sent("question 2"), 1);
    r.same("no question", r.probes, before);
  },
  "a turn whose transcript cannot be read for a moment is kept": async (r) => {
    await r.down(); await r.turn("s", 1); r.up();
    for (const f of r.records()) utimesSync(f, Date.now() / 1000 - 120, Date.now() / 1000 - 120);
    const away = `${r.transcript("s")}.away`;
    renameSync(r.transcript("s"), away);
    await r.turn("other", 2);
    r.same("both records stay", r.records().length, 2);
    renameSync(away, r.transcript("s"));
    await r.turn("other", 3);
    r.same("sent later", r.texts("s"), pair(1));
  },
  "a turn whose transcript cannot be read is also kept when the server cannot be asked": async (r) => {
    await r.down(); await r.turn("s", 1);
    for (const f of r.records()) utimesSync(f, Date.now() / 1000 - 120, Date.now() / 1000 - 120);
    const away = `${r.transcript("s")}.away`;
    renameSync(r.transcript("s"), away);
    await r.hook({ session_id: "s", transcript_path: r.transcript("s"), prompt_id: "55555555-0000-4000-8000-000000000000", prompt: "question 2" });
    await r.idle();
    r.same("all records stay", r.records().length, 3);
    renameSync(away, r.transcript("s")); r.up();
    r.row("s", { type: "user", promptId: "55555555-0000-4000-8000-000000000000", message: { role: "user", content: "question 2" } });
    await r.turn("s", 3);
    r.same("all", r.texts("s"), [...pair(1), "question 2", ...pair(3)]);
  },
  "the current server gets no turn after one whose transcript is gone": async (r) => {
    r.knowsIds = false;
    await r.down(); await r.turn("s", 1); r.up();
    for (const f of r.records()) utimesSync(f, Date.now() / 1000 - 120, Date.now() / 1000 - 120);
    rmSync(r.transcript("s"));
    await r.turn("s", 2);
    r.same("the later turns arrive", r.texts("s"), pair(2));
    r.same("no record is left", r.records().length, 0);
  },
  "two sessions at once do not mix": async (r) => {
    await r.down();
    await Promise.all(["a", "b"].map(async (s) => { for (const n of [1, 2]) await r.turn(s, `${s}${n}`); }));
    r.up();
    await Promise.all(["a", "b"].map((s) => r.turn(s, `${s}3`)));
    for (const s of ["a", "b"]) r.same(`session ${s}`, r.texts(s), pair(`${s}1`, `${s}2`, `${s}3`));
  },
  "a session closed while offline is sent by the next one": async (r) => {
    await r.down(); await r.turn("closed", 1); r.up();
    await r.turn("next", 2);
    r.same("the closed session", r.texts("closed"), pair(1));
    r.same("the next session", r.texts("next"), pair(2));
  },
  "a hook killed halfway loses nothing, and its lock does not stay": async (r) => {
    r.answer = () => "stall";
    const { prompt_id } = await r.user("s", "question 1");
    const lock = join(r.state, "unsent", "s", "s", ".lock");
    for (let i = 0; i < 100 && !(existsSync(lock) && readFileSync(lock, "utf8").trim()); i++) await sleep(50);
    process.kill(Number(readFileSync(lock, "utf8")), "SIGKILL");
    r.answer = () => "ok";
    await r.reply("s", prompt_id, "answer 1"); await r.idle(20_000).catch(() => {});
    r.problems = r.problems.filter((p) => !p.startsWith("background"));   // the killed run's credential copy stays until the sweep
    r.same("both turns", r.texts("s"), pair(1));
  },
  "a compacted and resumed transcript still holds the turn": async (r) => {
    await r.down(); await r.turn("s", 1);
    r.row("s", { type: "system", subtype: "compact_boundary" });
    r.row("s", { type: "user", isCompactSummary: true, promptId: "99999999-0000-4000-8000-000000000000", message: { role: "user", content: "summary question 1 answer 1" } });
    r.up(); await r.turn("s", 2);
    r.same("all", r.texts("s"), pair(1, 2));
  },
  "a very long turn arrives whole, now and later": async (r) => {
    const long = "ä\"\\\n line ".repeat(90_000);
    const { prompt_id } = await r.user("s", long); await r.idle();
    await r.down(); await r.reply("s", prompt_id, long); await r.idle(); r.up();
    await r.user("s", "short"); await r.idle();
    r.same("lengths", r.texts("s").map((t) => t.trimEnd().length), [long.trimEnd().length, long.trimEnd().length, 5]);
    r.check("content", r.texts("s")[0]?.trimEnd() === long.trimEnd() && r.texts("s")[1]?.trimEnd() === long.trimEnd(), r.log());
  },
  "a half-written line in the transcript costs only itself": async (r) => {
    await r.down(); await r.turn("s", 1);
    appendFileSync(r.transcript("s"), '{"type":"assistant","message":{"content":[{"type":"te\n');
    await r.turn("s", 2);
    appendFileSync(r.transcript("s"), '{"type":"user","promptId":"0000');
    r.up();
    await r.hook({ session_id: "s", transcript_path: r.transcript("s"), prompt_id: "11111111-0000-4000-8000-000000000000", prompt: "question 3" });
    await r.idle();
    r.same("all", r.texts("s"), [...pair(1, 2), "question 3"]);
  },
  "a prompt stored in another form is found by its prompt id": async (r) => {
    await r.down();
    await r.user("s", "/review the diff", { row: "<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>the diff</command-args>" });
    await r.user("s", "look at this", { row: [{ type: "text", text: "look at this" }, { type: "image", source: {} }] });
    await r.idle(); r.up();
    await r.user("s", "last"); await r.idle();
    r.same("texts", r.texts("s"), ["/review the diff", "look at this", "last"]);
  },
  "turns of one account never go to another": async (r) => {
    await r.turn("s", 1);
    await r.down(); await r.turn("s", 2); r.up();
    r.signIn("tok-b1", "bob");
    await r.turn("s", 3);
    r.same("bob has only the turn made with bob's sign-in", r.texts("s", "bob"), pair(3));
    r.same("alice has no turn of bob", r.texts("s"), pair(1));
    r.signIn("tok-a2", "alice");
    await r.turn("s", 4);
    r.same("alice's turns arrive when alice is back", r.texts("s"), pair(1, 2, 4));
    r.same("and nothing more for bob", r.texts("s", "bob"), pair(3));
  },
  "a turn whose account is not known is not sent with another sign-in": async (r) => {
    await r.down(); await r.turn("s", 1); r.up();
    r.signIn("tok-b1", "bob");
    await r.turn("s", 2);
    r.same("bob", r.texts("s", "bob"), pair(2));
    r.same("alice", r.texts("s"), []);
  },
  "a run that has started sends no kept turn after a sign-out or with another sign-in": async (r) => {
    await r.turn("s", 0);
    for (const [n, token] of [[1, ""], [2, "tok-b1"]] as const) {
      await r.down(); await r.turn("s", n); r.up();
      const before = r.requests.length;
      r.answer = () => "long";
      const run = r.user("s", `next ${n}`);
      for (let i = 0; i < 400 && r.requests.length === before; i++) await sleep(25);
      r.signIn(token, token ? "bob" : undefined);
      await run; await r.idle();
      r.same("only the request that was open", r.requests.length - before, 1);
      r.answer = () => "ok";
      r.signIn("tok-a1", "alice");
      await r.user("s", `last ${n}`); await r.idle();
    }
    r.same("all arrive for their account", r.texts("s"), [...pair(0, 1), "next 1", "last 1", ...pair(2), "next 2", "last 2"]);
    r.same("nothing for the other account", r.texts("s", "bob"), []);
  },
  "a server question is not asked after a sign-out": async (r) => {
    await r.turn("s", 1);
    const probes = r.probes, before = r.requests.length;
    r.answer = () => "long-403";
    const run = r.user("s", "question 2");
    for (let i = 0; i < 400 && r.requests.length === before; i++) await sleep(25);
    r.signIn("");
    await run; await r.idle();
    r.same("questions", r.probes - probes, 0);
    r.same("the turn is kept", r.records().length, 1);
  },
  "a sign-in renewed while a hook waits for the lock loses no turn": async (r) => {
    await r.turn("s", 0);
    r.answer = (b) => b.content === "question 1" ? "long" : "ok";
    await r.user("s", "question 1");
    await r.locked("s");
    r.signIn("tok-a2", "alice");
    await r.user("s", "question 2");
    r.signIn("tok-a3", "alice");
    await r.idle();
    await r.turn("s", 3);
    r.same("all, once", r.texts("s"), [...pair(0), "question 1", "question 2", ...pair(3)]);
    r.same("no record is left", r.records().length, 0);
  },
  "a turn without a prompt id never goes to another account after a renewal": async (r) => {
    await r.turn("s", 1);
    for (const [token, account] of [["tok-b1", "bob"], ["tok-a2", "alice"]] as const) {
      r.signIn("tok-a1", "alice"); r.expired.add("tok-a1"); r.requests.length = 0;
      await r.user("s", `for ${account}`, { noId: true });
      await r.refused(); r.signIn(token, account);
      const done = () => r.log().includes("capture user: not sent") && (account === "bob" || r.sent("for alice") === 2);
      for (let i = 0; i < 800 && !done() && !r.texts("s", "bob").length; i++) await sleep(25);
      await r.idle();
    }
    r.same("bob", r.texts("s", "bob"), []);
    r.same("alice", r.texts("s"), [...pair(1), "for alice"]);
  },
  "a client without prompt ids keeps its turns when its sign-in is renewed": async (r) => {
    await r.user("s", "one", { noId: true }); await r.idle();
    r.expired.add("tok-a1");
    await r.user("s", "two", { noId: true });
    await r.refused(); r.signIn("tok-a2", "alice");
    for (let i = 0; i < 400 && r.texts("s").length < 2 && !r.log().includes("not sent"); i++) await sleep(25);
    await r.idle();
    r.same("both", r.texts("s"), ["one", "two"]);
  },
  "a sign-in that expires before its first turn, and is renewed, loses no turn": async (r) => {
    await r.start(); await r.known(1);
    r.expired.add("tok-a1");
    const { prompt_id } = await r.user("s", "question 1");
    await r.refused(); r.signIn("tok-a2", "alice"); await r.idle();
    await r.reply("s", prompt_id, "answer 1"); await r.idle();
    r.same("both, once", r.texts("s"), pair(1));
    r.same("no record is left", r.records().length, 0);
  },
  "the same without a prompt id": async (r) => {
    await r.start(); await r.known(1);
    r.expired.add("tok-a1");
    await r.user("s", "question 1", { noId: true });
    await r.refused(); r.signIn("tok-a2", "alice");
    for (let i = 0; i < 400 && !r.texts("s").length && !r.log().includes("not sent"); i++) await sleep(25);
    r.same("stored", r.texts("s"), ["question 1"]);
  },
  "a sign-in renewed just after the start is known before its first turn": async (r) => {
    // The old one is still in the store when the hook starts, expired or not.
    for (const [i, old] of ["valid", "expired"].entries()) {
      const [a, b, c] = ["a", "b", "c"].map((t) => `tok-${old}-${t}`);
      r.signIn(a, "alice");
      if (old === "expired") r.expired.add(a);
      const before = await r.known(0, 0);
      await r.start();
      if (old === "valid") await r.known(before + 1);
      r.signIn(b, "alice");
      await r.known(before + (old === "valid" ? 2 : 1));
      r.expired.add(b); r.requests.length = 0;
      await r.user(`s${i}`, "question 1");
      await r.refused(); r.signIn(c, "alice"); await r.idle();
      r.same(old, r.texts(`s${i}`), ["question 1"]);
    }
  },
  "a session that starts beside a turn or a tool still sees a renewal": async (r) => {
    await r.turn("s", 1);
    await r.brainsTool();
    await r.start();
    await sleep(2_500);   // the first look is over
    r.signIn("tok-a2", "alice");
    r.same("known", await r.known(2), 2);
  },
  "a sign-in made some seconds after the session start is known": async (r) => {
    r.signIn(""); await r.start(); await sleep(2_500); r.signIn("tok-a1", "alice");
    r.same("known", await r.known(1), 1);
  },
  "a keychain that does not answer is read once by a session start": async (r) => {
    const bin = join(r.dir, "bin"), count = join(r.dir, "reads"); mkdirSync(bin);
    writeFileSync(join(bin, "security"), `#!/bin/sh\necho x >>'${count}'\nexec sleep 30\n`, { mode: 0o755 });
    // brains-account.sh alone, because the inbox reads the keychain too.
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: r.dir, TMPDIR: r.dir, BRAINS_STATE_DIR: r.state, BRAINS_ENDPOINT: `http://127.0.0.1:${r.port}` } as Record<string, string>;
    for (const k of Object.keys(env)) if (/^(BRAINS_(CLAUDE|CREDENTIAL|API|INBOX)|CLAUDE|PLUGIN)/.test(k)) delete env[k];
    spawnSync(BASH, [join(HOOKS, "brains-account.sh"), "start"], { env, stdio: "ignore" });
    await sleep(12_000);
    // None when a slow machine stops the command before it writes.
    r.check("not read again", !existsSync(count) || readFileSync(count, "utf8").length <= 2);
  },
  "a sign-in renewed during a run, by a brains tool or by the prompt, sends the reply": async (r) => {
    for (const how of ["tool", "prompt"]) {
      const [a, b, c] = ["a", "b", "c"].map((t) => `tok-${how}-${t}`);
      r.signIn(a, "alice");
      const before = await r.known(0, 0);
      const { prompt_id } = await r.user(how, "question 1");
      for (let i = 0; i < 400 && !r.texts(how).length; i++) await sleep(25);
      await r.known(before + 1);
      if (how === "tool") await sleep(12_000);   // the look after the prompt is over
      r.signIn(b, "alice");
      if (how === "tool") await r.brainsTool();
      await r.known(before + 2);
      r.expired.add(b); r.requests.length = 0;
      const sent = r.reply(how, prompt_id, "answer 1");
      await r.refused(); r.signIn(c, "alice"); await sent; await r.idle();
      r.same(how, r.texts(how), pair(1));
    }
  },
  "the account of a sign-in from the start does not send its turn to another account": async (r) => {
    await r.start(); await r.known(1);
    r.expired.add("tok-a1");
    await r.user("s", "question 1");
    await r.refused(); r.signIn("tok-b1", "bob"); await r.idle();
    await r.turn("s", 2);
    r.same("bob", r.texts("s", "bob"), pair(2));
    r.same("the turn is kept", r.records().length, 1);
    r.signIn("tok-a2", "alice");
    await r.turn("s", 3);
    r.same("alice gets it later", r.texts("s"), pair(1, 3).filter((t) => t !== "answer 1"));
  },
  "a sign-in that was never asked in its life keeps its turn and is not guessed": async (r) => {
    await r.turn("s", 1);
    r.signIn("tok-a2", "alice"); r.expired.add("tok-a2");
    await r.start(); await sleep(10_000);
    await r.user("s", "question 2");
    await r.refused(); r.signIn("tok-a3", "alice"); await r.idle();
    r.same("not sent", r.texts("s"), pair(1));
    r.same("kept", r.records().length, 1);
  },
  "the start does not wait for the account, and works with no network": async (r) => {
    const plain = async () => { const t: number[] = []; for (let i = 0; i < 3; i++) t.push((await r.start()).ms); return Math.min(...t); };
    r.probe = () => "slow";
    const asked = await plain();
    await r.known(1);
    const known = await plain();
    r.check("a slow answer costs nothing", asked < known + 1_500, [asked, known]);
    r.signIn("tok-a2", "alice"); await r.down();
    const off = await plain();
    r.check("no network costs nothing", off < known + 1_500, [off, known]);
    r.same("nothing is learned", await r.known(0, 0), 1);
    r.up(); await r.start();
    r.same("learned later", await r.known(2), 2);
    r.check("no chat text is asked with", r.requests.length === 0, r.requests);
  },
  "many brains tools together cause few looks, and none without a known sign-in": async (r) => {
    const count = join(r.dir, "reads");
    const env = r.before("shasum", `echo x >>${count}`);
    const tool = () => r.hook({ session_id: "s" }, env, "brains-account.sh");
    const reads = () => existsSync(count) ? readFileSync(count, "utf8").length / 2 : 0;
    await tool(); await sleep(9_000);
    r.same("no read before the first use", reads(), 0);
    await r.start(); await r.known(1); await sleep(7_000);
    writeFileSync(count, "");
    await Promise.all(Array.from({ length: 12 }, tool)); await sleep(14_000);
    r.check("few", reads() >= 1 && reads() <= 4, reads());
  },
  "a Stop that a hook continued does not read the sign-in": async (r) => {
    const count = join(r.dir, "reads");
    const env = r.before("shasum", `echo x >>${count}`);
    const stop = (stop_hook_active: boolean) => r.hook({ session_id: "s", transcript_path: r.transcript("s"), last_assistant_message: "answer", stop_hook_active }, env);
    await stop(true); await sleep(9_000);
    r.same("again", [existsSync(count), await r.known(0, 0), r.requests.length], [false, 0, 0]);
    await stop(false);
    r.same("the first one", await r.known(1), 1);
  },
  "after a failed keychain read, brains tools read it again only when a prompt could": async (r) => {
    await r.start(); await r.known(1); await sleep(9_000);
    const count = join(r.dir, "reads"), bin = join(r.dir, "bin"); mkdirSync(bin);
    const keychain = (answer: string) => writeFileSync(join(bin, "security"), `#!/bin/sh\necho x >>'${count}'\n${answer}\n`, { mode: 0o755 });
    // No sign-in file, so the hooks use the keychain; HOME has none of the user's.
    const env = { PATH: `${bin}:${process.env.PATH}`, BRAINS_CLAUDE_CREDENTIALS_FILE: "" };
    const reads = () => existsSync(count) ? readFileSync(count, "utf8").length / 2 : 0;
    const tool = async () => { const n = reads(); await r.hook({ session_id: "s" }, env, "brains-account.sh"); await sleep(9_000); return reads() - n; };
    const off = () => existsSync(join(r.state, "unsent", ".look-off"));
    keychain("exit 128");
    r.same("the first tool, and the next ones", [await tool() > 0, await tool(), await tool()], [true, 0, 0]);
    keychain(`cat '${r.store}'`);
    await r.hook({ session_id: "s", transcript_path: r.transcript("s"), prompt: "question 1" }, env); await sleep(9_000);
    r.same("a prompt that could read it", [off(), await tool() > 0], [false, true]);
    keychain("exit 128");
    await r.hook({ session_id: "s", transcript_path: r.transcript("s"), prompt: "question 2" }, env);
    r.same("a prompt that could not", [off(), await tool()], [true, 0]);
  },
  "turns made while signed out are never sent": async (r) => {
    await r.turn("s", 1);
    r.signIn("");
    const before = r.requests.length;
    await r.turn("s", 2);
    r.same("no request while signed out", r.requests.length, before);
    r.same("no record while signed out", r.records().length, 0);
    r.signIn("tok-a1");
    await r.turn("s", 3);
    r.same("only the turns made while signed in", r.texts("s"), pair(1, 3));
  },
  "turns the hook did not see are never sent": async (r) => {
    await r.turn("s", 1);
    for (const t of ["question off", "answer off"]) r.row("s", { type: t[0] === "q" ? "user" : "assistant", promptId: "22222222-0000-4000-8000-000000000000", message: { id: "off", role: "user", content: [{ type: "text", text: t }] } });
    await r.turn("s", 2);
    r.same("only the seen turns", r.texts("s"), pair(1, 2));
  },
  "the same text twice is two turns": async (r) => {
    await r.user("s", "yes"); await r.idle(); await r.user("s", "yes"); await r.idle();
    r.same("both", r.texts("s"), ["yes", "yes"]);
  },
  "a client without prompt ids sends each turn once, as before": async (r) => {
    await r.user("s", "question 1", { noId: true }); await r.idle();
    r.same("stored", r.texts("s"), ["question 1"]);
    r.check("without an id", !("turn_id" in r.requests[0].body) && !("ts" in r.requests[0].body), r.requests[0].body);
    r.same("no record", r.records().length, 0);
  },
  "a hostile session id makes no path": async (r) => {
    for (const s of ["../../escape", ".", "..", "a/b"]) await r.hook({ session_id: s, transcript_path: r.transcript("x"), prompt_id: "33333333-0000-4000-8000-000000000000", prompt: "hi" });
    await r.idle();
    r.check("no record", !existsSync(join(r.state, "unsent", "s")), r.records());
    r.same("each turn is still sent once", r.requests.length, 4);
  },
  "the records hold no text and no token, for the user only": async (r) => {
    await r.turn("s", "SECRETWORD");
    await r.down(); await r.turn("s", "SECRETWORD2");
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? [join(d, e.name), ...walk(join(d, e.name))] : [join(d, e.name)]);
    const all = [join(r.state, "unsent"), ...walk(join(r.state, "unsent"))];
    r.same("two records", r.records().length, 2);
    for (const p of all) {
      const st = statSync(p);
      r.check(`mode of ${p}`, (st.mode & 0o777) === (st.isDirectory() ? 0o700 : 0o600), (st.mode & 0o777).toString(8));
      if (st.isFile()) r.check(`text in ${p}`, !/SECRETWORD|tok-/.test(readFileSync(p, "utf8")) && st.size < 400, readFileSync(p, "utf8"));
    }
  },
  "the hook does not wait for the server": async (r) => {
    // The shipped limit of 20 seconds, so that a slow machine does not look like a hook that waits.
    r.hooks = SHIPPED;
    r.answer = () => "hang";
    const a = await r.user("s", "question 1");
    const b = await r.reply("s", a.prompt_id, "answer 1");
    r.check("both hooks return at once", a.ms < 15_000 && b.ms < 15_000, [a.ms, b.ms]);
    await r.down(); await r.idle();
  },
  "a secret does not leave the machine, in a turn, a reply or a turn sent later": async (r) => {
    const key = "ghp_" + "FAKE".repeat(9), mark = "[secret removed: github token]";
    const first = await r.user("s", `use ${key} here`); await r.idle();
    await r.reply("s", first.prompt_id, `I used ${key}.`); await r.idle();
    await r.down();
    const second = await r.user("s", `again ${key}`); await r.idle();
    await r.reply("s", second.prompt_id, `password: FAKEfake0 and ${key}`); await r.idle();
    r.up();
    await r.turn("s", 3);
    await r.user("s", `no record ${key}`, { noId: true }); await r.idle();
    r.same("each turn, once, with a mark", r.texts("s"), [`use ${mark} here`, `I used ${mark}.`, `again ${mark}`,
      `password: [secret removed: password] and ${mark}`, ...pair(3), `no record ${mark}`]);
    r.check("no request has it", !/FAKE/.test(JSON.stringify(r.requests)), r.requests);
    r.check("no log line has it", !/FAKE/.test(r.log()), r.log());
    r.same("no record is left", r.records().length, 0);
  },
  "the id that leaves the machine says nothing about a removed secret": async (r) => {
    const ids: string[] = [];
    for (const [i, word] of ["FAKEfake0", "FAKEfake1"].entries()) {
      const session = `s${i}`, prompt_id = "55555555-0000-4000-8000-000000000000", prompt = `password: ${word}`;
      await r.hook({ session_id: session, transcript_path: r.transcript(session), prompt_id, prompt }); await r.idle();
      ids.push(r.stored.alice.find((t) => t.session === session)!.id!);
    }
    r.check("the same id for two passwords", ids[0] && ids[0] === ids[1], ids);
    r.check("the id names its prompt and role, and ends in a hash", /^55555555-0000-4000-8000-000000000000:user:k[0-9a-f]{16}$/.test(ids[0]), ids);
  },
  "a turn keeps its id when the filter changes between two tries": async (r) => {
    r.limits({});
    const file = r.filter();
    r.answer = () => "store-then-stall";
    await r.user("s", "password: FAKEfake0"); await r.idle();
    r.answer = () => "ok";
    writeFileSync(file, readFileSync(file, "utf8").replace("[secret removed: ", "[other mark: "));
    await r.turn("s", 2);
    const ids = r.requests.filter((q) => q.body.content.startsWith("password")).map((q) => q.body.turn_id);
    r.check("sent two times with one id", ids.length === 2 && ids[0] === ids[1], ids);
    r.same("stored once", r.texts("s"), ["password: [secret removed: password]", ...pair(2)]);
  },
  "a turn without a secret keeps its id when a later filter finds one": async (r) => {
    r.limits({});
    const file = r.filter();
    const full = readFileSync(file, "utf8");
    writeFileSync(file, "def remove_secrets: .;\n");
    r.answer = () => "store-then-stall";
    await r.user("s", "password: FAKEfake0"); await r.idle();
    r.answer = () => "ok";
    writeFileSync(file, full);
    await r.turn("s", 2);
    const ids = r.requests.filter((q) => q.body.content.startsWith("password")).map((q) => q.body.turn_id);
    r.check("sent two times with one id", ids.length === 2 && ids[0] === ids[1], ids);
  },
  "a record of the version without a filter does not send the hash of a secret": async (r) => {
    await r.down();
    const secret = await r.user("s", "password: FAKEfake0"); await r.idle();
    const plain = await r.user("t", "question 1"); await r.idle();
    const old: string[] = [];
    for (const file of r.records()) {
      const fields = readFileSync(file, "utf8").split("\t");
      old.push(`${[secret, plain][file.includes("/t/") ? 1 : 0].prompt_id}:user:${fields[2]}`);
      fields[0] = old.at(-1)!;
      writeFileSync(file, fields.join("\t"));
    }
    r.up();
    await r.reply("s", secret.prompt_id, "answer 1"); await r.idle();
    await r.reply("t", plain.prompt_id, "answer 1"); await r.idle();
    const id = (session: string) => r.stored.alice.find((t) => t.session === session && t.role === "user")!.id!;
    r.same("two old records", old.length, 2);
    for (const [session, turn] of [["s", secret], ["t", plain]] as const)
      r.check(`a new id with the key in ${session}`, id(session).startsWith(`${turn.prompt_id}:user:k`) && !old.includes(id(session)), [id(session), old]);
    r.same("all are stored", [r.texts("s").length, r.texts("t").length], [2, 2]);
  },
  "the hash in the id needs the key of the computer, which is never sent": async (r) => {
    const file = join(r.state, "turn-id-key"), prompt = "pin 4711";
    const prompt_id = "55555555-0000-4000-8000-000000000000";
    const id = async (session: string) => {
      await r.hook({ session_id: session, transcript_path: r.transcript(session), prompt_id, prompt }); await r.idle();
      return r.stored.alice.find((t) => t.session === session)!.id!;
    };
    const first = await id("s0"), key = readFileSync(file, "utf8");
    r.check("a random key", /^[0-9a-f]{64}\n$/.test(key), key.length);
    r.same("only the user can read it", statSync(file).mode & 0o777, 0o600);
    const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
    r.same("the hash", first, `${prompt_id}:user:k${sha(key + prompt)}`);
    r.same("the same turn has the same id", await id("s1"), first);
    r.same("the key stays", readFileSync(file, "utf8"), key);
    rmSync(file);
    r.check("another key gives another id", await id("s2") !== first, first);
    const sent = JSON.stringify(r.requests);
    r.check("no key in a request or in the log", ![key, readFileSync(file, "utf8")].some((k) => (sent + r.log()).includes(k.trim())), "");
    r.same("no other file of the key", readdirSync(r.state).filter((f) => f.startsWith("turn-id-key")), ["turn-id-key"]);
  },
  "a turn that is recorded two times is stored one time": async (r) => {
    const prompt_id = "55555555-0000-4000-8000-000000000000", turn = { session_id: "s", transcript_path: r.transcript("s"), prompt_id, prompt: "question 1" };
    await r.hook(turn); await r.idle();
    await r.hook(turn); await r.idle();
    const ids = r.requests.filter((q) => q.body.content).map((q) => q.body.turn_id);
    r.check("two requests with one id", ids.length === 2 && ids[0] === ids[1], ids);
    r.same("stored once", r.texts("s"), ["question 1"]);
  },
  "hooks that start together use one key": async (r) => {
    const prompt_id = "55555555-0000-4000-8000-000000000000";
    const sessions = ["s0", "s1", "s2", "s3", "s4", "s5"];
    // Each one is ready with its key at another time, and after all have seen that there is none.
    const env = r.before("od", "sleep 1.$((RANDOM % 9))");
    await Promise.all(sessions.map((session_id) => r.hook({ session_id, transcript_path: r.transcript(session_id), prompt_id, prompt: "question 1" }, env)));
    await r.idle();
    const ids = r.stored.alice.map((t) => t.id);
    r.check("one id", ids.length === 6 && new Set(ids).size === 1, ids);
  },
  "a key file that is not valid is replaced by a new key": async (r) => {
    const file = join(r.state, "turn-id-key"), target = join(r.dir, "other"), zeros = "0".repeat(64) + "\n";
    const prompt_id = "55555555-0000-4000-8000-000000000000";
    const id = async (session: string) => {
      await r.hook({ session_id: session, transcript_path: r.transcript(session), prompt_id, prompt: "question 1" }); await r.idle();
      return r.stored.alice.find((t) => t.session === session)!.id!;
    };
    const bad: [string, () => void][] = [
      ["empty", () => writeFileSync(file, "")],
      ["not whole", () => writeFileSync(file, "0123")],
      ["other text", () => writeFileSync(file, "z".repeat(64) + "\n")],
      ["a link", () => { writeFileSync(target, zeros); symlinkSync(target, file); }],
      ["a link to nothing", () => symlinkSync(join(r.dir, "nothing"), file)],
    ];
    const keys = new Set<string>();
    for (const [i, [name, make]] of bad.entries()) {
      rmSync(file, { force: true }); make();
      const first = await id(`a${i}`), key = readFileSync(file, "utf8");
      r.check(`${name}: a new key`, /^[0-9a-f]{64}\n$/.test(key) && key !== zeros && lstatSync(file).isFile(), key.length);
      r.same(`${name}: the same turn has the same id`, await id(`b${i}`), first);
      keys.add(key);
    }
    r.same("each key is another one", keys.size, bad.length);
    r.same("the target of the link stays", readFileSync(target, "utf8"), zeros);
    r.same("no copy is left", readdirSync(r.state).filter((f) => f.startsWith("turn-id-key")), ["turn-id-key"]);
  },
  "a hook does not replace the key that another one just repaired": async (r) => {
    const file = join(r.state, "turn-id-key"), key = "ab".repeat(32) + "\n", count = join(r.dir, "reads");
    writeFileSync(file, "0123");
    // The other hook puts its key there after the first read of the damaged file.
    const env = r.before("cat", `case "$*" in *turn-id-key) echo x >>${count}; [ "$(wc -l <${count})" -ne 2 ] || printf '${key.trim()}\\n' >${file} ;; esac`);
    await r.user("s", "question 1", { env }); await r.idle();
    r.same("the key of the other hook stays", readFileSync(file, "utf8"), key);
    const sha = createHash("sha256").update(key + "question 1").digest("hex").slice(0, 16);
    r.check("and is used", r.stored.alice[0].id!.endsWith(`:k${sha}`), r.stored.alice);
  },
  "hooks that repair the key together use one key": async (r) => {
    writeFileSync(join(r.state, "turn-id-key"), "0123");
    const prompt_id = "55555555-0000-4000-8000-000000000000", sessions = ["s0", "s1", "s2", "s3", "s4", "s5"];
    // All have read the damaged file before the first one repairs it.
    const env = r.before("cat", 'case "$*" in *turn-id-key) sleep 0.$((RANDOM % 5)) ;; esac');
    await Promise.all(sessions.map((session_id) => r.hook({ session_id, transcript_path: r.transcript(session_id), prompt_id, prompt: "question 1" }, env)));
    await r.idle();
    const ids = r.stored.alice.map((t) => t.id);
    r.check("one id", ids.length === 6 && new Set(ids).size === 1, ids);
    r.same("nothing else is left", readdirSync(r.state).filter((f) => f.startsWith("turn-id-key")), ["turn-id-key"]);
  },
  "a good key that cannot be read stays": async (r) => {
    await r.user("s", "question 1"); await r.idle();
    const file = join(r.state, "turn-id-key"), key = readFileSync(file, "utf8");
    await r.user("s", "question 2", { env: r.before("cat", 'case "$*" in *turn-id-key) exit 1 ;; esac') }); await r.idle();
    r.same("the same key", readFileSync(file, "utf8"), key);
    r.same("the turn is sent", r.texts("s"), ["question 1", "question 2"]);
    r.check("logged", r.log().includes("the key for turn ids cannot be used"), r.log());
  },
  "the key keeps its mode, and old copies of it are removed": async (r) => {
    await r.user("s", "question 1"); await r.idle();
    const file = join(r.state, "turn-id-key"), key = readFileSync(file, "utf8");
    const old = `${file}.123.456`, young = `${file}.123.457`, lock = `${file}.repair`, own = `${file}.bak`;
    for (const f of [old, young, lock, own]) writeFileSync(f, key, { mode: 0o600 });
    const past = Date.now() / 1000 - 600;
    for (const f of [old, lock, own]) utimesSync(f, past, past);
    for (const mode of [0o644, 0o000]) {
      chmodSync(file, mode);
      await r.user("s", `question ${mode}`); await r.idle();
      r.same(`the mode after ${mode.toString(8)}`, statSync(file).mode & 0o777, 0o600);
      r.same("the same key", readFileSync(file, "utf8"), key);
    }
    r.same("the old files of a stopped hook are gone, a young one and one of the user stay", [old, lock, young, own].map((f) => existsSync(f)), [false, false, true, true]);
  },
  "without a usable key a turn is sent with a random hash, and keeps it": async (r) => {
    r.limits({});
    const file = join(r.state, "turn-id-key");
    const bad: [string, () => void][] = [
      ["a folder", () => mkdirSync(file)],
      ["a folder with a file", () => { mkdirSync(file); writeFileSync(join(file, "x"), ""); }],
    ];
    mkdirSync(r.state, { recursive: true });
    const hashes: string[] = [];
    for (const [i, [name, make]] of bad.entries()) {
      rmSync(file, { recursive: true, force: true }); make();
      const session = `s${i}`;
      r.answer = () => "store-then-stall";
      await r.user(session, "pin 4711"); await r.idle();
      r.answer = () => "ok";
      await r.turn(session, 2);
      const ids = r.requests.filter((q) => q.body.session_id === session && q.body.content === "pin 4711").map((q) => q.body.turn_id!);
      r.check(`${name}: sent two times with one id`, ids.length === 2 && ids[0] === ids[1] && /:k[0-9a-f]{16}$/.test(ids[0]), ids);
      r.same(`${name}: stored once`, r.texts(session), ["pin 4711", ...pair(2)]);
      hashes.push(ids[0]?.split(":").at(-1)!);
      r.same(`${name}: it stays as it was`, [statSync(file).isDirectory(), readdirSync(file).length], [true, i]);
      r.same(`${name}: nothing beside it`, readdirSync(r.state).filter((f) => f.startsWith("turn-id-key")), ["turn-id-key"]);
      const sha = createHash("sha256").update("0".repeat(64) + "\npin 4711").digest("hex").slice(0, 16);
      r.check(`${name}: not used as a key`, hashes[i] !== `k${sha}`, hashes[i]);
    }
    // No random source, so no key can be made.
    rmSync(file, { recursive: true, force: true });
    await r.user("s9", "pin 4711", { env: r.before("od", "exit 1") }); await r.idle();
    r.same("no key was made", existsSync(file), false);
    r.same("sent without a random source", r.texts("s9"), ["pin 4711"]);
    hashes.push(r.stored.alice.find((t) => t.session === "s9")?.id?.split(":").at(-1)!);
    r.same("each value is another one", new Set(hashes).size, bad.length + 1);
    r.check("logged", r.log().includes("the key for turn ids cannot be used"), r.log());
  },
  "the id is in the record before the first request": async (r) => {
    r.answer = () => "store-then-stall";
    await r.user("s", "question 1");
    for (let i = 0; i < 400 && !r.requests.length; i++) await sleep(25);
    r.same("the id that was sent", readFileSync(r.records()[0], "utf8").split("\t")[0], r.requests[0].body.turn_id);
    await r.idle();
  },
  "a filter that fails for one turn does not send the turn before it again": async (r) => {
    await r.down();
    const { prompt_id } = await r.user("s", "question 1"); await r.idle();
    await r.reply("s", prompt_id, "answer 1"); await r.idle();
    r.up();
    // The first turn has its id. jq stops for the ids of the others.
    const env = r.before("jq", 'case "$*" in *"remove_secrets | norm"*) exit 5 ;; esac');
    await r.user("s", "question 2", { env }); await r.idle();
    r.same("one request", r.requests.map((q) => q.body.content), ["question 1"]);
    r.same("the two others stay", r.records().length, 2);
    await r.turn("s", 3);
    r.same("all, in order", r.texts("s"), [...pair(1), "question 2", ...pair(3)]);
  },
  "a turn whose filter takes the whole run is dropped after some tries": async (r) => {
    r.limits({ UNSENT_RUN_SECONDS: 10 });   // a busy machine needs some seconds before the filter
    const env = r.before("jq", 'case "$*" in *content:remove_secrets*) sleep 11 ;; esac');
    await r.user("s", "question 1", { env }); await r.idle();
    r.same("not sent", r.requests.length, 0);
    r.same("the record stays", r.records().length, 1);
    r.check("it counts as a try", readFileSync(r.records()[0], "utf8").split("\t")[5] === "1", readFileSync(r.records()[0], "utf8"));
    r.edit(r.records()[0], 5, "9");
    const own = r.records()[0];
    await r.user("s", "question 2", { env }); await r.idle();
    r.check("dropped", !existsSync(own) && r.log().includes("dropped after 10 tries"), r.log());
    r.check("logged", r.log().includes("the secret filter took"), r.log());
  },
  "a filter that fails sends nothing, and the turns go out when it works again": async (r) => {
    r.limits({});
    const module = r.filter(), good = readFileSync(module);
    await r.down();
    await r.turn("s", 1);
    r.up();
    writeFileSync(module, "def broken: {;\n");
    const { prompt_id } = await r.user("s", "question 2"); await r.idle();
    r.same("no request", r.requests.filter((q) => q.body.content).length, 0);
    r.same("the records stay", r.records().length, 3);
    r.check("logged", r.log().includes(": unfiltered"), r.log());
    writeFileSync(module, good);
    for (const f of r.records()) utimesSync(f, Date.now() / 1000 - 120, Date.now() / 1000 - 120);
    await r.reply("s", prompt_id, "answer 2"); await r.idle();
    r.same("all sent later, in order", r.texts("s"), pair(1, 2));
  },
  "a filter that fails only for the request body keeps the record": async (r) => {
    // jq stops for the request body, and works for the id.
    const env = r.before("jq", 'case "$*" in *content:remove_secrets*) exit 5 ;; esac');
    const { prompt_id } = await r.user("s", "question 1", { env }); await r.idle();
    r.same("no request", r.requests.length, 0);
    r.same("the record stays", r.records().length, 1);
    r.check("it counts as a try", readFileSync(r.records()[0], "utf8").split("\t")[5] === "1", readFileSync(r.records()[0], "utf8"));
    r.check("logged", r.log().includes("capture user: unfiltered"), r.log());
    await r.user("t", "question 2", { env, noId: true }); await r.idle();
    r.check("a turn without a record is not sent", r.requests.length === 0 && r.log().includes("not sent, the secret filter failed"), r.log());
    for (const f of r.records()) utimesSync(f, Date.now() / 1000 - 120, Date.now() / 1000 - 120);
    await r.reply("s", prompt_id, "answer 1"); await r.idle();
    r.same("sent later, in order", r.texts("s"), pair(1));
  },
  "records older than a week are removed at session start": async (r) => {
    await r.down(); await r.turn("s", 1); await r.turn("s", 2);
    const [old] = r.records().sort();
    const week = Date.now() / 1000 - 8.5 * 86400;
    renameSync(old, old.replace(/\/[0-9]+-/, `/${Math.floor(week * 1000)}-`));
    await new Promise<void>((done) => {
      const p = spawn(BASH, [join(HOOKS, "brains-start.sh")], { env: { PATH: process.env.PATH!, HOME: r.dir, BRAINS_STATE_DIR: r.state, BRAINS_CREDENTIAL_STORE_DISABLED: "1" }, stdio: ["pipe", "ignore", "ignore"] });
      p.on("close", () => done()); p.stdin.end('{"session_id":"s"}');
    });
    r.check("only the old one", !existsSync(old) && r.records().length === 3, r.records());
  },
};

const filter = process.argv[2] ?? "";
const picked = Object.entries(cases).filter(([n]) => n.includes(filter));
let failed = 0, next = 0;
// Ten at a time: each case is a few processes, and a loaded machine makes the timed ones unreliable.
await Promise.all(Array.from({ length: Number(process.env.BRAINS_TEST_JOBS ?? 10) }, async () => {
  while (next < picked.length) {
    const i = next++;
    const [name, run] = picked[i];
    const rig = new Rig(`c${i}`);
    try { await run(rig); } catch (e) { rig.problems.push(String(e)); }
    await rig.down();
    if (rig.problems.length) failed++;
    console.log(`  ${rig.problems.length ? "FAIL" : "PASS"}  ${name}${rig.problems.map((p) => `\n        ${p.slice(0, 600)}`).join("")}`);
    if (rig.problems.length) console.log(rig.log().split("\n").filter((l) => l.includes("capture")).slice(-12).map((l) => `        | ${l}`).join("\n"));
    // For scripts/mutation-coverage.sh, which needs only one failure.
    if (failed && process.env.BRAINS_FAIL_FAST === "1") { rmSync(root, { recursive: true, force: true }); process.exit(1); }
  }
}));
rmSync(root, { recursive: true, force: true });
console.log(`\n${picked.length - failed} passed, ${failed} failed (${picked.length} total)`);
process.exit(failed ? 1 : 0);
