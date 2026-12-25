#!/usr/bin/env bun
// Contract test for Codex turns that are sent again (plugins/brains/hooks/brains-codex-unsent.sh).
//
// Drives the REAL hook under a stub `codex` program (stub-codex.ts) and a server that behaves like
// the real one (server.ts). real-codex.ts beside it does the same with the real Codex CLI.
//
// Run:   bun run tests/codex-unsent/run.ts [name filter]
// BRAINS_TEST_BASH=<path> runs the hook with another bash.

import "../no-banners.ts";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Brains } from "./server.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "brains codex-")));   // with a space, on purpose
const PLUGIN = join(root, "cache", "brains", "brains", "9.9.9");
cpSync(resolve(import.meta.dir, "..", "..", "plugins", "brains"), PLUGIN, { recursive: true });
const HOOK = join(PLUGIN, "hooks", "brains-codex-unsent.sh");
{
  // The waits are for a real day; nothing else differs.
  let s = readFileSync(HOOK, "utf8");
  for (const [a, b] of [["\nMIN_AGE=60 ", "\nMIN_AGE=1 "], ["\nMARGIN_SECONDS=70 ", "\nMARGIN_SECONDS=${TEST_MARGIN:-0} "], ["\nSLOT_SECONDS=600 ", "\nSLOT_SECONDS=${TEST_SLOT:-1} "], ["\nRUN_SECONDS=45\n", "\nRUN_SECONDS=${TEST_RUN:-8}\n"], ["\nCALL_SECONDS=20\n", "\nCALL_SECONDS=${TEST_CALL:-3}\n"]]) {
    if (s.split(a).length !== 2) throw new Error(`${JSON.stringify(a)} moved; update this suite`);
    s = s.replace(a, b);
  }
  writeFileSync(HOOK, s);
}
const CODEX = join(root, "bin", "codex");
mkdirSync(join(root, "bin"));
{
  const p = Bun.spawnSync([process.execPath, "build", "--compile", join(import.meta.dir, "stub-codex.ts"), "--outfile", CODEX], { stdout: "ignore", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`cannot build the stub: ${p.stderr}`);
  // macOS checks a new program for some seconds at its first start.
  Bun.spawnSync([CODEX], { env: { PATH: process.env.PATH!, STUB_HOOK: "/dev/null" }, stdin: "ignore" });
}

const CAPTURE = (event: string) => `[hooks.state."brains@brains:hooks/codex-capture-hooks.json:${event}:0:0"]\n`;
const ON = `${CAPTURE("user_prompt_submit")}trusted_hash = "sha256:a"\n\n${CAPTURE("stop")}trusted_hash = "sha256:b"\n`;

let rigs = 0;
class Rig {
  dir: string; brains = new Brains(); server: ReturnType<typeof Bun.serve>;
  status = 200;
  refuse: (args: any) => boolean = () => false;
  slow: (args: any) => boolean = () => false;
  slot = 1; margin = 0; call = 3; run = 8; args = ["exec", "hello"];
  codex = CODEX; hookFile = HOOK; path = process.env.PATH!; bash = Bun.which(process.env.BRAINS_TEST_BASH ?? "bash")!;
  private stub: any;
  constructor(name: string) {
    this.dir = join(root, `${++rigs}-${name.replace(/\W+/g, "-").slice(0, 50)}`);
    for (const d of ["home", "state"]) mkdirSync(join(this.dir, d), { recursive: true });
    this.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
      if (this.status !== 200) return new Response("", { status: this.status });
      const { signIn, args } = await req.json() as any;
      if (!signIn) return new Response("", { status: 401 });
      if (this.slow(args)) await Bun.sleep(4_500);
      const answer = this.refuse(args) ? new Error("no") : this.brains.call(signIn, args);
      return Response.json({ content: [{ type: "text", text: String(answer) }], isError: answer instanceof Error });
    } });
    this.stub = { url: `http://127.0.0.1:${this.server.port}` };
    this.signIn("alice", 60);
    this.config(ON);
  }
  set(change: object) { Object.assign(this.stub, change); writeFileSync(join(this.dir, "stub.json"), JSON.stringify(this.stub)); }
  signIn(account: string, minutesAgo: number) { this.set({ signIn: { account, since: Date.now() - minutesAgo * 60_000 } }); }
  config(text: string) { writeFileSync(join(this.dir, "home", "config.toml"), text); }
  transcript(session: string) { return join(this.dir, `rollout-${session}.jsonl`); }
  write(session: string, ...payloads: object[]) {
    const old = existsSync(this.transcript(session)) ? readFileSync(this.transcript(session), "utf8") : "";
    writeFileSync(this.transcript(session), old + payloads.map((payload) => `${JSON.stringify({ timestamp: "t", type: "x", payload })}\n`).join(""));
  }
  async hook(event: object) {
    const p = Bun.spawn([this.codex, ...this.args], {
      env: { PATH: this.path, HOME: join(this.dir, "home"), CODEX_HOME: join(this.dir, "home"), PLUGIN_ROOT: PLUGIN, PLUGIN_DATA: join(this.dir, "state"),
        BRAINS_STATE_DIR: join(this.dir, "state"), STUB_STATE: join(this.dir, "stub.json"), STUB_HOOK: this.hookFile, STUB_BASH: this.bash, TEST_SLOT: String(this.slot), TEST_MARGIN: String(this.margin), TEST_CALL: String(this.call), TEST_RUN: String(this.run), STUB_GONE: this.codex === CODEX ? "" : "1" },
      stdin: new Blob([JSON.stringify(event)]), stdout: "pipe", stderr: "pipe",
    });
    const started = Date.now();
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0 || out || err) throw new Error(`the hook must be silent: code ${code}, ${out}${err}`);
    return Date.now() - started;
  }
  /** One prompt or reply: in the session file, as the first request (unless lost), and in the hook. */
  async turn(session: string, turn: string, role: "user" | "assistant", text: string, how: { first?: boolean; event?: object; shown?: string } = {}) {
    if (role === "user") this.write(session, { type: "task_started", turn_id: turn });
    this.write(session, { type: "message", role, content: [{ type: "text", text: how.shown ?? text }], internal_chat_message_metadata_passthrough: { turn_id: turn } });
    if (how.first) this.brains.call(this.stub.signIn, { session_id: session, role, content: text, client: "codex" });
    return this.hook({ session_id: session, turn_id: turn, cwd: this.dir, transcript_path: this.transcript(session),
      ...(role === "user" ? { hook_event_name: "UserPromptSubmit", prompt: text } : { hook_event_name: "Stop", last_assistant_message: text }), ...how.event });
  }
  /** A later turn of another session, which makes the hook send. It is never sent itself. */
  async later() {
    await Bun.sleep(2_100);
    await this.idle();
    if (this.kept().length === 0) return;   // a slow machine: a hook of the turns has sent them
    const before = this.starts();
    await this.hook({ session_id: "later", turn_id: "later", transcript_path: null, hook_event_name: "UserPromptSubmit", prompt: "later" });
    for (let i = 0; i < 400 && this.starts() === before; i++) await Bun.sleep(50);
    if (this.starts() === before) throw new Error("no send was started");
    await this.idle();
  }
  async idle() { for (let i = 0; i < 400 && this.files().some((n) => n.startsWith(".pipes")); i++) await Bun.sleep(50); }
  stubLog() { try { return readFileSync(join(this.dir, "stub.json.log"), "utf8"); } catch { return ""; } }
  starts() { return this.stubLog().split("\n").filter((l) => l.startsWith("start")).length; }
  running() {
    return [...this.stubLog().matchAll(/^start (\d+)/gm)].map((m) => Number(m[1])).filter((pid) => { try { return process.kill(pid, 0); } catch { return false; } });
  }
  files() { try { return readdirSync(join(this.dir, "state", "unsent-codex")); } catch { return []; } }
  kept() { return this.files().filter((n) => /^\d-/.test(n)).sort(); }
  log() { try { return readFileSync(join(this.dir, "state", "brains.log"), "utf8"); } catch { return ""; } }
}

const cases: [string, (r: Rig) => Promise<void>][] = [];
const test = (name: string, run: (r: Rig) => Promise<void>) => cases.push([name, run]);
const eq = (got: unknown, want: unknown, what = "") => {
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`);
};

test("a lost turn is sent again, and a stored one is not stored twice", async (r) => {
  await r.turn("s1", "t1", "user", "one", { first: true });
  await r.turn("s1", "t1", "assistant", "two");
  await r.turn("s1", "t2", "user", "three");
  await r.turn("s1", "t2", "assistant", "four", { first: true });
  await r.later(); await r.later();
  eq(r.brains.of("alice", "s1").sort(), ["four", "one", "three", "two"]);
  eq(r.kept(), []);
});
test("the turns stay while the server is away, and go when it is back", async (r) => {
  r.status = 503;
  await r.turn("s1", "t1", "user", "one"); await r.turn("s1", "t1", "assistant", "two");
  await r.later();
  eq([r.brains.stored.length, r.kept().length], [0, 2]);
  eq(r.kept().every((n) => n.startsWith("0-")), true, "an absent server costs no try");
  r.status = 200;
  await r.later();
  eq([r.brains.of("alice"), r.kept()], [["one", "two"], []]);
});
test("a sign-in that expired, and that Codex then refreshed", async (r) => {
  r.set({ signIn: null });
  await r.turn("s1", "t1", "user", "one"); await r.later();
  eq(r.kept().length, 1);
  r.signIn("alice", 60); await r.later();
  eq(r.brains.of("alice"), ["one"]);
});
test("a turn never goes to a sign-in that is newer than its Codex process", async (r) => {
  r.status = 503; await r.turn("s1", "t1", "user", "alice's"); await Bun.sleep(1_100); await r.idle(); r.status = 200;
  r.signIn("bob", 0); await r.later();
  eq([r.brains.stored, r.kept()], [[], []]);
  eq(r.brains.calls.map((c) => c.answered), ['{"stored":false}']);
  r.signIn("alice", 0); await r.later();
  eq(r.brains.stored, []);
});
// The server cannot know that the account is the same, so it takes the safe side.
test("a new sign-in, also to the same account, loses the unsent turns from before it", async (r) => {
  r.set({ signIn: null });
  await r.turn("s1", "t1", "user", "one"); await Bun.sleep(1_100); await r.idle();
  r.signIn("alice", 0); await r.later();
  eq([r.brains.stored, r.kept()], [[], []]);
});
test("a sign-in from shortly before the Codex process is refused, because the ages have a margin", async (r) => {
  r.margin = 70; r.status = 503;
  await r.turn("s1", "t1", "user", "one"); await r.later(); r.status = 200;
  r.signIn("bob", 1); await r.later();
  eq([r.brains.stored, r.brains.calls.map((c) => c.answered), r.kept()], [[], ['{"stored":false}'], []]);
  const { args } = r.brains.calls[0];
  eq(args.client_age_seconds >= args.age_seconds + 70, true, JSON.stringify(args));
  r.signIn("alice", 3); await r.turn("s1", "t2", "user", "two"); await r.later();
  eq(r.brains.of("alice"), ["two"]);
});
test("the margin is longer than one send", async () => {
  const s = readFileSync(resolve(import.meta.dir, "../../plugins/brains/hooks/brains-codex-unsent.sh"), "utf8");
  const n = (name: string) => Number(new RegExp(`^${name}=(\\d+)`, "m").exec(s)![1]);
  eq(n("MARGIN_SECONDS") >= n("RUN_SECONDS") + n("CALL_SECONDS"), true);
});
test("the ages that the server gets", async (r) => {
  await r.turn("s1", "t1", "user", "one"); await r.later();
  const { args } = r.brains.calls[0];
  eq(args.client_age_seconds >= args.age_seconds && args.age_seconds >= 1 && args.client_age_seconds < 60, true, JSON.stringify(args));
  eq([args.session_id, args.role, args.client, args.turn_id.startsWith("t1:user:")], ["s1", "user", "codex", true]);
});
const other = (r: Rig) => r.hook({ session_id: "x", turn_id: `x${Date.now()}`, transcript_path: null, hook_event_name: "Stop", last_assistant_message: "x" });
test("two sends are never closer than the limit, wherever the clock stands", async (r) => {
  r.status = 503; await r.turn("s1", "t1", "user", "one"); await Bun.sleep(1_100);
  r.slot = 8;
  await Bun.sleep((15_000 - (Date.now() % 8_000)) % 8_000);   // one second before a multiple of the limit
  await r.idle(); rmSync(join(r.dir, "state", "unsent-codex", ".run"), { force: true });   // a slow first hook has sent
  const before = r.starts();
  await other(r); await Bun.sleep(1_500); await r.idle(); await other(r); await Bun.sleep(1_500); await r.idle();
  eq(r.starts() - before, 1);
  await Bun.sleep(6_000); await other(r); await Bun.sleep(1_500); await r.idle();
  eq(r.starts() - before, 2, "after the limit");
});
test("no send starts while another one runs, and a send that was killed blocks none", async (r) => {
  r.set({ hang: "initialize" }); r.call = 30;
  await r.turn("s1", "t1", "user", "one"); await Bun.sleep(1_100);
  for (let i = 0; i < 3; i++) { await other(r); await Bun.sleep(1_200); }
  eq([r.starts(), r.running().length], [1, 1]);
  const lock = join(r.dir, "state", "unsent-codex", ".lock");
  rmSync(join(r.dir, "state", "unsent-codex", ".run"), { force: true }); await other(r); await Bun.sleep(1_200);
  eq([r.starts(), r.running().length], [1, 1], "the lock of a living send, also without the time of its start");
  process.kill(Number(readFileSync(lock, "utf8")), "SIGKILL");
  process.kill(r.running()[0], "SIGKILL");
  r.set({ hang: undefined });
  // A busy computer can stop or slow one send, and then a later hook sends.
  for (let n = 0; n < 4 && r.kept().length; n++) {
    await other(r);
    for (let i = 0; i < 100 && r.kept().length; i++) await Bun.sleep(50);
  }
  eq(r.brains.of("alice"), ["one"], `starts ${r.starts()}, files ${r.files()}`);
  for (let i = 0; i < 100 && existsSync(lock); i++) await Bun.sleep(50);
  eq(existsSync(lock), false);
});
test("no send starts when there is no turn to send", async (r) => {
  await other(r); await Bun.sleep(1_500);
  eq([r.starts(), r.files().includes(".run")], [0, false]);
});
test("a send removes what a stopped hook left more than ten minutes ago", async (r) => {
  r.status = 503; await r.turn("s1", "t1", "user", "one");
  const dir = join(r.dir, "state", "unsent-codex"), left = [".new.1", ".other.1", ".store.1", ".run.1"], old = Date.now() / 1000 - 700;
  mkdirSync(join(dir, ".pipes.old"));
  for (const f of left) { writeFileSync(join(dir, f), ""); utimesSync(join(dir, f), old, old); }
  utimesSync(join(dir, ".pipes.old"), old, old); writeFileSync(join(dir, ".new.2"), "");
  // Not later(), which waits until no folder for pipes is there.
  await Bun.sleep(2_100); await other(r);
  eq(r.files().filter((f) => [".pipes.old", ".new.2", ...left].includes(f)), [".new.2"]);
});
// Codex can start a hook through a shell. More than eight processes away it is not searched.
for (const [shells, kept] of [[1, 1], [9, 0]])
  test(`${shells} shell(s) between Codex and its hook: ${kept ? "a" : "no"} record`, async (r) => {
    const real = r.bash; r.bash = join(r.dir, "shell"); r.slot = 100_000; r.status = 503;
    writeFileSync(r.bash, `#!/bin/sh\nn="\${DEPTH:-${shells}}"\n[ "$n" -gt 0 ] || exec "${real}" "$@"\nDEPTH=$((n - 1)) "$0" "$@"\nexit $?\n`, { mode: 0o755 });
    await r.turn("s1", "t1", "user", "one");
    eq(r.kept().length, kept);
  });
test("no record for a folder without a full path", async (r) => {
  await r.turn("s1", "t1", "user", "one", { event: { cwd: "p" } });
  eq(r.kept(), []);
});
test("no record under a project setting that cannot be read", async (r) => {
  const project = join(r.dir, "p"); mkdirSync(join(project, ".codex"), { recursive: true });
  writeFileSync(join(project, ".codex", "config.toml"), "x = 1\n", { mode: 0o000 });
  await r.turn("s1", "t1", "user", "one", { event: { cwd: project } });
  eq(r.kept(), []);
});
test("a setting in one project does not hide the earlier one of another project", async (r) => {
  const projects = ["p1", "p2"].map((p) => join(r.dir, p));
  for (const [i, p] of projects.entries()) {
    mkdirSync(join(p, ".codex"), { recursive: true }); writeFileSync(join(p, ".codex", "config.toml"), `[mcp_servers.brains]\nurl = "x"\n`);
    await r.turn("s1", `t${i}`, "user", "one", { event: { cwd: p } }); rmSync(join(p, ".codex"), { recursive: true });
  }
  const file = join(r.dir, "state", "unsent-codex", ".other");
  writeFileSync(file, readFileSync(file, "utf8").replace(/^\d+/gm, String(Math.floor(Date.now() / 1000) + 30)));
  for (const p of projects) await r.turn("s2", "t3", "user", "two", { event: { cwd: p } });
  eq(r.kept(), []);
});
test("the server gets no hash of a secret, and the same id each time", async (r) => {
  const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
  const token = `ghp_${"FAKE".repeat(9)}`, text = `my token is ${token}`;
  r.refuse = () => true;
  await r.turn("s1", "t1", "user", text); await r.later();
  const file = () => readFileSync(join(r.dir, "state", "unsent-codex", r.kept()[0]), "utf8");
  eq(file().split("\t")[3], hash(text), "the hash that finds the turn stays in the record");
  eq([file().includes(token), file().includes("t1:user:")], [false, true]);
  const id = file().split("\t")[8];
  const keyFile = join(r.dir, "state", "turn-id-key"), key = readFileSync(keyFile, "utf8");
  eq([/^[0-9a-f]{64}\n$/.test(key), statSync(keyFile).mode & 0o777], [true, 0o600]);
  eq(id, `t1:user:k${hash(`${key}my token is [secret removed: github token]`)}`);
  // A new version of the filter must not change the id: the server may have stored the turn.
  const lib = join(r.dir, "plugin"); cpSync(PLUGIN, lib, { recursive: true });
  writeFileSync(join(lib, "hooks/lib/brains-secrets.jq"), 'def remove_secrets: "other";\n');
  r.hookFile = join(lib, "hooks", "brains-codex-unsent.sh");
  r.refuse = () => false; r.brains.calls = [];
  await r.later();
  eq(r.brains.calls.map((c) => [c.args.turn_id, c.args.turn_id.includes(hash(text))]), [[id, false]]);
  eq([r.brains.stored.length, r.kept()], [1, []]);
});
test("without a usable key the id does not come from the text, and stays the same", async (r) => {
  mkdirSync(join(r.dir, "state", "turn-id-key"));
  r.refuse = () => true;
  await r.turn("s1", "t1", "user", "one"); await r.later();
  const id = () => readFileSync(join(r.dir, "state", "unsent-codex", r.kept()[0]), "utf8").split("\t")[8];
  const first = id(); eq(/^t1:user:k[0-9a-f]{16}$/.test(first), true, first);
  r.refuse = () => false; await r.later();
  eq([r.brains.calls.map((c) => c.args.turn_id), r.kept()], [[first], []]);
});
test("a record with a hash without the key gets a new id", async (r) => {
  r.status = 503; await r.turn("s1", "t1", "user", "one"); await r.later(); r.status = 200;
  const file = join(r.dir, "state", "unsent-codex", r.kept()[0]), fields = readFileSync(file, "utf8").split("\t");
  fields[8] = `t1:user:${fields[3]}`; writeFileSync(file, fields.join("\t"));
  await r.later();
  eq(r.brains.calls.map((c) => /^t1:user:k[0-9a-f]{16}$/.test(c.args.turn_id)), [true]);
});
test("nothing is sent when the secret filter fails, and the turn stays", async (r) => {
  const lib = join(r.dir, "plugin"); cpSync(PLUGIN, lib, { recursive: true });
  rmSync(join(lib, "hooks/lib/brains-secrets.jq"));
  const real = r.hookFile; r.hookFile = join(lib, "hooks", "brains-codex-unsent.sh");
  await r.turn("s1", "t1", "user", "one"); await r.later();
  eq([r.brains.calls, r.kept().length], [[], 1]);
  r.hookFile = real; await r.later();
  eq([r.brains.of("alice"), r.kept()], [["one"], []]);
});
test("an empty answer is a refusal, so the text is not sent again", async (r) => {
  r.brains.call = ((_: unknown, args: any) => { r.brains.calls.push({ args, account: "", answered: "" }); return ""; }) as any;
  await r.turn("s1", "t1", "user", "one"); await r.later(); await r.later();
  eq([r.brains.calls.length, r.kept()], [1, []]);
});
for (const [what, stub] of [["takes 20 seconds", { connect: 20_000 }], ["fails", { connectFails: true }]] as [string, object][])
  test(`a turn stays when the connection to brains ${what}, and is stored once later`, async (r) => {
    r.set(stub); r.call = 20; r.run = 45;   // the real limits
    await r.turn("s1", "t1", "user", "one", { first: true }); await r.later();
    eq([r.brains.calls.length, r.kept().map((n) => n[0]), r.running()], [1, ["0"], []]);
    r.set({ connect: 0, connectFails: false }); await r.later();
    eq([r.brains.of("alice"), r.kept()], [["one"], []]);
  });
test("a connection to brains that is ready before the thread is not waited for", async (r) => {
  r.set({ earlyReady: true });
  await r.turn("s1", "t1", "user", "one"); await r.later();
  eq([r.brains.of("alice"), r.kept()], [["one"], []]);
});
test("a slow connection to brains does not make a stored turn look like a later one", async (r) => {
  r.set({ connect: 6_000 }); r.call = 10;
  await r.turn("s1", "t1", "user", "one", { first: true }); await r.later();
  eq([r.brains.of("alice"), r.kept()], [["one"], []]);
});
test("two sessions at the same time, and one send for all their hooks", async (r) => {
  r.status = 503;
  await Promise.all(["s1", "s2"].flatMap((s) => [r.turn(s, `${s}a`, "user", `${s} one`), r.turn(s, `${s}b`, "user", `${s} two`)]));
  await Bun.sleep(2_100);
  await r.idle();
  r.status = 200;
  const before = r.starts();
  r.slot = 100_000; rmSync(join(r.dir, "state", "unsent-codex", ".run"), { force: true });
  await Promise.all([1, 2, 3, 4].map((n) => r.hook({ session_id: "x", turn_id: `x${n}`, transcript_path: null, hook_event_name: "Stop", last_assistant_message: "x" })));
  await Bun.sleep(4_000); await r.idle();
  eq(r.starts() - before, 1);
  for (const s of ["s1", "s2"]) eq(r.brains.of("alice", s).sort(), [`${s} one`, `${s} two`]);
});

for (const [why, config] of [
  ["a capture hook is switched off", ON.replace(`${CAPTURE("stop")}`, `${CAPTURE("stop")}enabled = false\n`)],
  ["a capture hook was not reviewed", ON.slice(0, ON.indexOf(CAPTURE("stop")))],
  ["only another plugin's hooks are trusted", ON.replaceAll("brains@brains", "brains@other")],
  ["there is no setting", ""],
]) test(`nothing is recorded or sent when ${why}`, async (r) => {
  r.config(config);
  await r.turn("s1", "t1", "user", "one"); await Bun.sleep(1_100); await r.turn("s1", "t2", "user", "two");
  eq([r.files(), r.starts()], [[], 0]);
});
test("switching capture off deletes the records, and switching it on brings none back", async (r) => {
  r.status = 503; await r.turn("s1", "t1", "user", "one"); eq(r.kept().length, 1);
  r.config(ON.replace(CAPTURE("stop"), `${CAPTURE("stop")}enabled = false\n`));
  await r.turn("s1", "t2", "user", "two"); eq(r.kept(), []);
  r.config(ON); r.status = 200; await r.turn("s1", "t3", "user", "three"); await r.later();
  eq(r.brains.of("alice"), ["three"]);
});
test("turns that the server always refuses do not hold back the turns behind them", async (r) => {
  r.refuse = (a) => a.content.startsWith("bad");
  r.status = 503;
  for (let i = 0; i < 6; i++) await r.turn("s1", `b${i}`, "user", `bad ${i}`);
  await r.turn("s1", "last-turn", "user", "good");
  await Bun.sleep(1_100); await r.idle(); r.status = 200;
  await r.later(); await r.later(); await r.later();
  eq(r.brains.of("alice"), ["good"]);
});
for (const [why, change] of [["off", { enabled: false }], ["not trusted", { trust: "modified" }]] as const)
  test(`the records are deleted when Codex says that capture is ${why}`, async (r) => {
    r.set(change);
    await r.turn("s1", "t1", "user", "one"); await r.later();
    eq([r.kept(), r.brains.calls], [[], []]);
  });

for (const [why, event] of [
  ["a subagent thread", { agent_id: "a1" }], ["a session without a file", { transcript_path: null }],
  ["a path with a tab", { transcript_path: "/tmp/a\tb" }], ["an empty text", { prompt: " \n" }], ["a bad turn id", { turn_id: "../x" }],
] as const) test(`no record for ${why}`, async (r) => {
  await r.turn("s1", "t1", "user", "one", { event });
  eq(r.kept(), []);
});
for (const args of [["-p", "work"], ["-pwork"], ["--profile", "work"], ["--profile=work"], ["-c", "mcp_servers.brains.bearer_token_env_var=X"],
  ["-cmcp_servers.brains.enabled=false"], ["exec", "hello", "--config=mcp_oauth_credentials_store=\"file\""], ["--config", "mcp_servers.brains.url=\"x\""]])
  test(`no record under a Codex with its own setting: ${args.join(" ")}`, async (r) => {
    r.args = args; await r.turn("s1", "t1", "user", "one");
    eq(r.kept(), []);
  });

for (const args of [["exec", "run mkdir -p build, then\n -p and --profile x in mcp_servers and mcp_oauth"], ["-c", "model=\"x\"", "say -c mcp_servers.brains.url=x"], ["exec", "--", "-p"]])
  test(`a turn is recorded when only the prompt looks like a setting: ${JSON.stringify(args)}`, async (r) => {
    r.args = args; await r.turn("s1", "t1", "user", "one");
    eq(r.kept().length, 1);
  });
test("a Codex that was replaced while it runs still records and sends", async (r) => {
  const gone = () => { mkdirSync(join(r.dir, "old"), { recursive: true }); r.codex = join(r.dir, "old", "codex"); cpSync(CODEX, r.codex); };
  r.path = process.env.PATH!.split(":").filter((d) => !existsSync(join(d, "codex"))).join(":");
  gone(); await r.turn("s1", "t1", "user", "one");
  eq([existsSync(r.codex), r.kept().length], [false, 1], "with no other codex");
  await Bun.sleep(1_100); gone(); await r.turn("s1", "t2", "user", "two");
  eq([r.kept().length, r.starts()], [2, 0], "nothing to send with");
  r.path = `${join(root, "bin")}:${process.env.PATH}`; gone(); await r.later();
  eq(r.brains.of("alice"), ["one", "two"]);
});

test("no text on disk, and only the user can read the records", async (r) => {
  r.status = 503;
  await r.turn("s1", "t1", "user", "a-secret-sentence"); await r.later(); await r.idle();
  const dir = join(r.dir, "state", "unsent-codex");
  const all = r.files().filter((n) => !n.startsWith(".pipes")).map((n) => readFileSync(join(dir, n), "utf8")).join("") + r.log();
  eq([/secret/.test(all), statSync(dir).mode & 0o777, statSync(join(dir, r.kept()[0])).mode & 0o777], [false, 0o700, 0o600]);
});
test("texts that are hard to carry", async (r) => {
  const texts = ["  spaces \n", "tab\tquote\"back\\slash $HOME `x` %s", "ünï 🧠\u2028\nline", "[1]", "x".repeat(700_000), `"type":"task_started"`];
  for (const [i, t] of texts.entries()) await r.turn("s1", `t${i}`, "user", t);
  await r.turn("s1", "t9", "assistant", "trimmed", { shown: "\n trimmed \n" });
  await r.later();
  eq(r.brains.of("alice").map((t) => t.slice(0, 60)), [...texts, "trimmed"].map((t) => t.trim().slice(0, 60)));
});
test("other forms of the session file", async (r) => {
  r.write("s1", { type: "task_started", turn_id: "t1" }, { type: "user_message", message: "one" }, { type: "agent_message", message: "two" });
  r.write("s2", { type: "task_started", turn_id: "t2" }, { type: "item_completed", turn_id: "t2", item: { type: "UserMessage", content: [{ type: "text", text: "thr" }, { type: "text", text: "ee" }] } }, { type: "task_complete", turn_id: "t2", last_agent_message: "four" });
  const go = (s: string, t: string, event: object) => r.hook({ session_id: s, turn_id: t, cwd: r.dir, transcript_path: r.transcript(s), ...event });
  await go("s1", "t1", { hook_event_name: "UserPromptSubmit", prompt: "one" }); await go("s1", "t1", { hook_event_name: "Stop", last_assistant_message: "two" });
  await go("s2", "t2", { hook_event_name: "UserPromptSubmit", prompt: "three" }); await go("s2", "t2", { hook_event_name: "Stop", last_assistant_message: "four" });
  await r.later();
  eq(r.brains.of("alice"), ["one", "two", "three", "four"]);
});
test("a text that is not the turn's is never sent", async (r) => {
  await r.turn("s1", "t1", "user", "real", { shown: "fake" });
  r.write("s1", { type: "task_started", turn_id: "t2" }, { type: "user_message", message: "real" });   // the next turn
  await r.later();
  eq([r.brains.calls, r.kept().length], [[], 1]);
});
test("a turn whose text cannot be found is given up after some sends, also when nothing else is stored", async (r) => {
  r.refuse = () => true;
  for (let i = 0; i < 6; i++) await r.turn("s1", `t${i}`, "user", `real ${i}`, { shown: "fake" });
  await r.turn("s2", "good", "user", "good");
  await r.later();
  eq([r.kept().length, r.kept().filter((n) => n.startsWith("0-")).length], [7, 1], "only the refused call costs no try");
  const dir = join(r.dir, "state", "unsent-codex");
  for (const n of r.kept()) if (!n.startsWith("0-")) renameSync(join(dir, n), join(dir, n.replace(/^\d/, "9")));
  await r.later();
  eq([r.kept().map((n) => n[0]), r.brains.stored], [["0"], []]);
});
test("a turn that always fails does not hold back the others, and goes in the end", async (r) => {
  r.refuse = (a) => a.content === "bad";
  await r.turn("s1", "t1", "user", "bad");
  for (let i = 0; i < 2; i++) { await r.turn("s1", `u${i}`, "user", `good ${i}`); await r.later(); }
  eq([r.brains.of("alice"), r.kept().map((n) => n[0])], [["good 0", "good 1"], ["2"]]);
  const dir = join(r.dir, "state", "unsent-codex");
  cpSync(join(dir, r.kept()[0]), join(dir, r.kept()[0].replace(/^2/, "9"))); rmSync(join(dir, r.kept()[0]));
  await r.turn("s1", "u9", "user", "good 9"); await r.later();
  eq([r.brains.of("alice").length, r.kept()], [3, []]);
});
test("a server that does not know the turn id stores nothing, and the turns stay", async (r) => {
  r.brains.knowsIds = false;
  await r.turn("s1", "t1", "user", "one"); await r.later();
  eq([r.brains.stored, r.kept()[0]?.[0]], [[], "0"]);
  r.brains.knowsIds = true; await r.later();
  eq(r.brains.of("alice"), ["one"]);
});
test("a record of a week ago is dropped", async (r) => {
  r.status = 503; await r.turn("s1", "t1", "user", "one");
  const dir = join(r.dir, "state", "unsent-codex");
  cpSync(join(dir, r.kept()[0]), join(dir, `0-${Date.now() - 8 * 86_400_000}-1`));
  await r.hook({ session_id: "x", turn_id: "x", transcript_path: null, hook_event_name: "Stop", last_assistant_message: "x" });
  eq(r.kept().length, 1);
});
for (const [why, change] of [
  ["a user setting changes the brains server", (r) => r.config(`${ON}[mcp_servers.brains]\nurl = "x"\n`)],
  ["Codex runs with a profile", (r) => { r.args = ["--profile", "work"]; }],
  ["there is no codex program to send with", (r) => {
    r.path = process.env.PATH!.split(":").filter((d) => !existsSync(join(d, "codex"))).join(":");
    r.codex = join(r.dir, "codex"); cpSync(CODEX, r.codex);
  }],
] as [string, (r: Rig) => void][]) test(`a record of a week ago is dropped when ${why}`, async (r) => {
  r.status = 503; await r.turn("s1", "t1", "user", "one");
  const dir = join(r.dir, "state", "unsent-codex"), young = r.kept()[0], old = `0-${Date.now() - 8 * 86_400_000}-1`;
  cpSync(join(dir, young), join(dir, old));
  change(r);
  await r.hook({ session_id: "x", turn_id: "x", transcript_path: null, hook_event_name: "Stop", last_assistant_message: "x" });
  eq(r.kept(), [young]);
});
for (const method of ["initialize", "mcpServer/tool/call"])
  test(`a Codex that hangs in ${method} delays no turn and is stopped`, async (r) => {
    r.set({ hang: method });
    await r.turn("s1", "t1", "user", "one"); await Bun.sleep(2_100);
    const ms = await r.turn("s1", "t2", "user", "two");
    eq(ms < 3_000, true, `the hook took ${ms} ms`);
    await Bun.sleep(3_000); await r.idle(); await Bun.sleep(1_500);
    eq([r.files().filter((n) => n.startsWith(".pipes")), r.running()], [[], []]);
    eq(r.kept().length, 2);
  });
test("the sender starts in / and switches the user's other servers and plugins off", async (r) => {
  const server = { command: "x", env: { TOKEN: "a-secret" }, enabled: true };
  r.set({ config: { mcp_servers: { other: server, "with space": server, brains: server }, plugins: { "brains@brains": { enabled: true }, "x@y": { enabled: true } } } });
  await r.turn("s1", "t1", "user", "one"); await r.later();
  eq(/^start \d+ (.*)$/m.exec(r.stubLog())![1], "/");
  eq(JSON.parse(/thread\/start (.*)/.exec(r.stubLog())![1]), { cwd: "/", ephemeral: true, sandbox: "read-only", config: { mcp_servers: { other: { enabled: false }, "with space": { enabled: false } }, plugins: { "x@y": { enabled: false } }, features: { apps: false } } });
});
for (const [why, brains] of [["another account", { http_headers: { Authorization: "a-secret" } }], ["brains switched off", { enabled: false }]] as const)
  test(`a turn from a project with ${why} is dropped, and the others go`, async (r) => {
    const project = join(r.dir, "project"); mkdirSync(project);
    r.set({ projects: { [project]: { mcp_servers: { brains } } } });
    await r.turn("s1", "turn-1", "user", "in the project", { event: { cwd: project } });
    r.write("s2", { cwd: project });   // a session that started in the project
    writeFileSync(r.transcript("s2"), readFileSync(r.transcript("s2"), "utf8").replace('"type":"x"', '"type":"session_meta"'));
    await r.turn("s2", "turn-2", "user", "started in the project");
    await r.turn("s3", "turn-3", "user", "in a folder that is gone", { event: { cwd: join(r.dir, "gone") } });
    await r.turn("s4", "turn-4", "user", "outside");
    await r.later(); await r.later();
    eq([r.brains.stored.map((t) => t.content), r.kept()], [["outside"], []]);
  });
for (const [where, setting, kept] of [
  ["user", `[mcp_servers.brains]\nurl = "x"\n`, 0], ["project", `[mcp_servers.brains]\nurl = "x"\n`, 0],
  ["user", `[plugins."brains@brains".mcp_servers.brains]\nenabled = false\n`, 0], ["project", `mcp_servers.'brains'.enabled = false\n`, 0],
  ["project", `[mcp_servers]\nbrains = { url = "x" }\n`, 0], ["project", `mcp_servers = { brains = { url = "x" } }\n`, 0],
  ["project", `mcp_oauth_credentials_store = "file"\n`, 0], ["user", `[mcp_servers.brains-stage]\nurl = "x"\n[mcp_servers.my_brains]\nurl = "x"\n`, 1],
  ["user", `[plugins."brains@brains".mcp_servers.brains.tools.search]\napproval_mode = "approve"\n`, 1],
  ["project", `[mcp_servers.other]\ncommand = "/home/x/brains/run"\n# mcp_servers.brains\n[features]\nx = true\n`, 1],
  ["user", `[mcp_servers.fs]\ncommand = "npx"\nargs = [ # ]\n  "-y", # it's "\n  "/home/x/brains",\n  ["[mcp_servers.brains]"],\n]\nenabled = true\n`, 1],
  ["user", `[mcp_servers.fs]\nnote = """\n[mcp_servers.brains] \\""" "\n"""\ntext = \'\'\'\n/home/x/brains \\\'\'\'\n`, 1],
  ["user", `[mcp_servers.fs]\nargs = [\n  "a]", \']\', "\\"]",\n]\n[mcp_servers.brains]\nurl = "x"\n`, 0],
  ["project", `x = """a"""\ny = ""\nz = "#["\nmcp_servers.brains.enabled = false\n`, 0],
  ["project", `mcp_servers = { fs = { args = [\n"a"] }, brains = { url = "x" } }\n`, 0],
  ["user", `[mcp_servers.fs]\nargs = ["-c", """echo "hi""""]\n[mcp_servers.brains]\nurl = "x"\n`, 0],
  ["user", `notify = ["bash", "-c", \'\'\'echo \'\'x\'\'\'\'\']\n[mcp_servers.brains]\nurl = "x"\n`, 0],
  ["user", `[plugins]\n"brains@brains" = {\n  enabled = true,\n  mcp_servers = { "brains" = { enabled = false } },\n}\n`, 0],
  ["user", `plugins = { "brains@brains" = { mcp_servers = {\n  fs = { command = "x" },\n  brains = { enabled = false } } } }\n`, 0],
  ["project", `mcp_servers = { brains.tools.x.approval_mode = "approve", brains.url = "x" }\n`, 0],
  ["project", `x = [ "not closed"\n`, 0],
  ["project", `mcp_servers = {\n  fs = { command = "/home/x/brains/run", args = ["brains"] },\n}\n`, 1],
] as const) test(`${kept ? "a" : "no"} record with this ${where} setting: ${setting.replaceAll("\n", " ")}`, async (r) => {
  const cwd = join(r.dir, "p", "sub"); mkdirSync(cwd, { recursive: true });
  if (where === "user") r.config(`${ON}${setting}`);
  else { mkdirSync(join(r.dir, "p", ".codex")); writeFileSync(join(r.dir, "p", ".codex", "config.toml"), setting); }
  await r.turn("s1", "turn-1", "user", "one", { event: { cwd } });
  eq(r.kept().length, kept);
  if (kept) { await r.later(); eq(r.brains.of("alice"), ["one"]); }
});
test("a call without an answer does not hold back the turns behind it", async (r) => {
  r.slow = (a) => a.content === "slow";
  await r.turn("s1", "turn-1", "user", "slow"); await r.turn("s1", "turn-2", "user", "good");
  await r.later();
  eq(r.brains.of("alice").includes("good"), true, r.log());
});
test("the turns keep their order after the server was away", async (r) => {
  r.status = 503;
  const all = Array.from({ length: 7 }, (_, i) => `text ${i}`);
  for (const [i, t] of all.entries()) await r.turn("s1", `turn-${i}`, "user", t);
  await r.later(); r.status = 200; await r.later(); await r.later();
  eq(r.brains.of("alice"), all);
});
test("a later change of the user's brains settings sends no old turn, and they go after it", async (r) => {
  r.status = 503; await r.turn("s1", "turn-1", "user", "alice's"); await r.idle(); r.status = 200;
  r.config(`${ON}[mcp_servers.brains]\nurl = "x"\n`); r.signIn("bob", 60);
  await Bun.sleep(2_100); await r.turn("s2", "turn-2", "user", "bob's"); await Bun.sleep(1_500); await r.idle();
  eq([r.brains.calls, r.kept().length], [[], 1]);
  r.config(ON); r.signIn("alice", 60); await r.later();
  eq([r.brains.of("alice"), r.brains.of("bob")], [["alice's"], []]);
});
test("a turn is dropped when Codex keeps its sign-in in another place", async (r) => {
  r.status = 503; await r.turn("s1", "turn-1", "user", "alice's"); r.status = 200;
  r.config(`mcp_oauth_credentials_store = "file" # x\n${ON}`); r.signIn("bob", 60); await r.later();
  eq([r.brains.calls, r.kept()], [[], []]);
  await other(r);   // sees the new place, also when a slow turn-1 hook has sent before it changed
  await Bun.sleep(4_200); await r.turn("s1", "turn-2", "user", "bob's"); await r.later();
  eq(r.brains.of("bob"), ["bob's"]);
});
for (const where of ["user", "project"])
  test(`a Codex process from the time of another ${where} setting records nothing`, async (r) => {
    const setting = `[mcp_servers.brains]\nurl = "x"\n`, project = join(r.dir, "p"), sub = join(project, "sub");
    mkdirSync(join(project, ".codex"), { recursive: true }); mkdirSync(sub);
    if (where === "user") r.config(`${ON}${setting}`); else writeFileSync(join(project, ".codex", "config.toml"), setting);
    await r.turn("s1", "turn-1", "user", "one", { event: { cwd: sub } });
    r.config(ON); rmSync(join(project, ".codex"), { recursive: true });
    const other = join(r.dir, "state", "unsent-codex", ".other"), line = readFileSync(other, "utf8");
    // Each hook of the stub is a new process, so the time of the note moves instead.
    writeFileSync(other, line.replace(/^\d+/, String(Math.floor(Date.now() / 1000) + 30)));
    await r.turn("s1", "turn-2", "user", "two", { event: { cwd: sub } });
    eq(r.kept(), []);
    if (where === "project") { mkdirSync(`${project}x`); r.slot = 100_000; await r.turn("s2", "turn-3", "user", "elsewhere", { event: { cwd: `${project}x` } }); eq(r.kept().length, 1, "another folder"); rmSync(join(r.dir, "state", "unsent-codex", r.kept()[0])); }
    writeFileSync(other, line.replace(/^\d+/, "1000"));
    await r.turn("s1", "turn-4", "user", "four", { event: { cwd: sub } });
    eq(r.kept().length, 1, "a newer process");
  });
for (const [what, before] of [["user setting", `${ON}[mcp_servers.brains]\nurl = "x"\n`], ["place of the sign-in", `mcp_oauth_credentials_store = "file"\n${ON}`]] as const)
  test(`a ${what} that is gone before the first turn of its session records nothing`, async (r) => {
    const start = () => { const p = Bun.spawnSync([process.env.BRAINS_TEST_BASH ?? "bash", join(PLUGIN, "hooks", "brains-start.sh")], {
      stdin: Buffer.from(JSON.stringify({ session_id: "s1", cwd: r.dir, hook_event_name: "SessionStart" })),
      env: { PATH: process.env.PATH!, HOME: join(r.dir, "home"), CODEX_HOME: join(r.dir, "home"), PLUGIN_ROOT: PLUGIN, PLUGIN_DATA: join(r.dir, "state"), BRAINS_STATE_DIR: join(r.dir, "state"), BRAINS_CREDENTIAL_STORE_DISABLED: "1", BRAINS_ENDPOINT: "http://127.0.0.1:9" } }); if (p.exitCode !== 0) throw new Error("start"); };
    r.config(before); start(); r.config(ON);
    const other = join(r.dir, "state", "unsent-codex", ".other");
    if (what === "place of the sign-in") { eq(existsSync(other), false); await r.turn("s1", "turn-0", "user", "zero"); eq(r.kept(), [], "the turn that sees the change"); }
    writeFileSync(other, readFileSync(other, "utf8").replace(/^\d+/, String(Math.floor(Date.now() / 1000) + 30)));
    await r.turn("s1", "turn-1", "user", "one");
    eq(r.kept(), []);
  });
test("settings that change while a send starts stop it", async (r) => {
  r.status = 503; await r.turn("s1", "turn-1", "user", "one"); await Bun.sleep(1_100); await r.idle(); r.status = 200;
  r.set({ onThread: [join(r.dir, "home", "config.toml"), `${ON}[mcp_servers.brains]\nurl = "x"\n`] });
  await r.hook({ session_id: "x", turn_id: "x", transcript_path: null, hook_event_name: "Stop", last_assistant_message: "x" });
  for (let i = 0; i < 100 && !r.log().includes("not sent"); i++) await Bun.sleep(100);
  eq([r.brains.calls, r.kept().length], [[], 1], r.log());
});
test("a folder whose settings cannot be read costs no try", async (r) => {
  const project = join(r.dir, "project"); mkdirSync(project); r.set({ brokenFolder: project });
  r.status = 503; await r.turn("s1", "turn-1", "user", "one", { event: { cwd: project } }); await r.turn("s2", "turn-2", "user", "two"); r.status = 200;
  await r.later();
  eq([r.brains.of("alice"), r.kept().map((n) => n[0])], [["two"], ["0"]]);
});
test("settings that Codex cannot read delete no turn", async (r) => {
  const project = join(r.dir, "project"); mkdirSync(project);
  r.set({ broken: true }); await r.turn("s1", "turn-1", "user", "one", { event: { cwd: project } }); await r.later();
  eq(r.kept().length, 1, "of the user");
  r.set({ broken: false, brokenFolder: project }); await r.later();
  eq(r.kept().length, 1, "of the folder");
  r.set({ brokenFolder: undefined }); await r.later(); await r.later();
  eq(r.brains.of("alice"), ["one"]);
});
test("no turn is passed over for ever when others always fail", async (r) => {
  r.refuse = (a) => a.content.startsWith("bad");
  r.status = 503;
  for (const [i, t] of ["bad 0", "good 1", "good 2", "good 3", "good 4", "bad 5"].entries()) await r.turn("s1", `turn-${i}`, "user", t);
  await r.later(); await r.later(); r.status = 200;
  await r.later(); await r.later();
  eq(r.brains.of("alice").sort(), ["good 1", "good 2", "good 3", "good 4"]);
});
test("no locale is reset in bash itself, because Homebrew bash 5 can crash then", async () => {
  for (const f of ["brains-codex-unsent.sh", "brains-account.sh", "brains-turn.sh", "lib/brains-unsent.sh"]) {
    const file = join(PLUGIN, "hooks", f);
    if (existsSync(file)) eq(readFileSync(file, "utf8").split("\n").filter((l) => /(^|[^v]\s|[($|])LC_ALL=C/.test(l) && !/^\s*#/.test(l)), [], f);
  }
});
test("a link in place of the folder is not followed", async (r) => {
  const elsewhere = join(r.dir, "elsewhere"); mkdirSync(elsewhere);
  Bun.spawnSync(["ln", "-s", elsewhere, join(r.dir, "state", "unsent-codex")]);
  await r.turn("s1", "t1", "user", "one");
  eq(readdirSync(elsewhere), []);
});

const filter = process.argv[2];
const chosen = cases.filter(([name]) => !filter || name.includes(filter));
let failed = 0;
const queue = [...chosen];
await Promise.all(Array.from({ length: Number(process.env.BRAINS_TEST_JOBS ?? 4) }, async () => {
  for (let c; (c = queue.shift()); ) {
    const r = new Rig(c[0]);
    try { await c[1](r); console.log(`PASS ${c[0]}`); }
    catch (e) { failed++; console.log(`  FAIL  ${c[0]} — ${(e as Error).message}\n${r.log()}`); }
    r.server.stop(true);
    if (failed && process.env.BRAINS_FAIL_FAST === "1") queue.length = 0;
  }
}));
rmSync(root, { recursive: true, force: true });
console.log(`${chosen.length - failed}/${chosen.length} passed`);
process.exit(failed ? 1 : 0);
