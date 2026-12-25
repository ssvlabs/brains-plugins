#!/usr/bin/env bun
// Drives the REAL Codex CLI with this plugin, a fake model and a fake brains server. Not in CI:
// it needs `codex` on PATH and takes about two minutes. Codex gets its own CODEX_HOME and HOME,
// so it reads no real sign-in, setting or conversation, and all text is invented.
//
// Run:   bun run tests/codex-unsent/real-codex.ts
// BRAINS_TEST_BASH=<path> runs the hook with another bash.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Brains } from "./server.ts";

const CODEX = Bun.which("codex");
if (!CODEX) { console.log("skipped: codex is not on PATH"); process.exit(0); }
const root = realpathSync(mkdtempSync(join(tmpdir(), "brains real codex-")));   // with a space, on purpose
const home = join(root, "home"), work = join(root, "work"), market = join(root, "market"), project = join(root, "project");
for (const d of [home, work, join(project, ".codex")]) mkdirSync(d, { recursive: true });
cpSync(resolve(import.meta.dir, "..", ".."), market, { recursive: true, filter: (p) => !/\/(\.git|node_modules)$/.test(p) });

const brains = new Brains();
let mode: "ok" | "down" | "store-then-fail" = "ok";
let accounts: Record<string, { account: string; since: number }> = {};
const server = Bun.serve({
  port: 0, hostname: "127.0.0.1", idleTimeout: 60,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/responses")) {
      const id = `resp_${crypto.randomUUID()}`;
      const text = `reply ${[...JSON.stringify((await req.json() as any).input).matchAll(/say (\w+)/g)].at(-1)?.[1] ?? "?"}`;
      const item = { type: "message", role: "assistant", id: `msg_${id}`, status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
      const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
      return new Response([{ type: "response.created", response: { id } }, { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { id, output: [item], usage } }].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } });
    }
    if (path !== "/mcp") return new Response("", { status: 404 });
    if (req.method !== "POST") return new Response("", { status: 405 });
    const who = accounts[(req.headers.get("authorization") ?? "").replace("Bearer ", "")];
    if (!who) return new Response("", { status: 401 });
    const m = await req.json() as any;
    if (m.id === undefined) return new Response("", { status: 202 });
    const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id: m.id, result });
    if (m.method === "initialize") return ok({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "brains", version: "1" } });
    if (m.method === "tools/list") return ok({ tools: [{ name: "ingest_chat_turn", description: "x", inputSchema: { type: "object" } }] });
    if (m.method !== "tools/call") return Response.json({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no" } });
    if (mode === "down") return new Response("", { status: 503 });
    const answer = brains.call(who, m.params.arguments);
    if (mode === "store-then-fail") return new Response("", { status: 502 });
    return ok({ content: [{ type: "text", text: String(answer) }], isError: answer instanceof Error });
  },
});

// The sign-in is a header in this home's own config, which the plugin does not read.
const env = { PATH: process.env.PATH!, HOME: home, CODEX_HOME: home, LANG: "en_US.UTF-8" };
const url = `http://127.0.0.1:${server.port}`;
const signIn = (token: string, account: string, minutesAgo = 60) => {
  accounts = { [token]: { account, since: Date.now() - minutesAgo * 60_000 } };
  const file = join(market, "plugins/brains/.mcp.json");
  const d = JSON.parse(readFileSync(file, "utf8"));
  d.mcpServers.brains.url = `${url}/mcp`;
  d.mcpServers.brains.http_headers = { Authorization: `Bearer ${token}` };
  writeFileSync(file, JSON.stringify(d));
};
// Not spawnSync: that would also stop the server above.
const run = async (args: string[], cwd = work) => {
  const p = Bun.spawn([CODEX, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`codex ${args.join(" ")}: ${err} ${out}`);
};

async function hooks(trust: boolean) {
  const p = Bun.spawn([CODEX!, "app-server"], { cwd: "/", env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const lines = (async function* () { let b = ""; for await (const c of p.stdout) { b += Buffer.from(c).toString(); let n; while ((n = b.indexOf("\n")) >= 0) { yield JSON.parse(b.slice(0, n)); b = b.slice(n + 1); } } })();
  const call = async (id: number, method: string, params: unknown) => {
    p.stdin.write(`${JSON.stringify({ id, method, params })}\n`); p.stdin.flush();
    while (true) { const { value, done } = await lines.next(); if (done) throw new Error("app-server ended"); if (value.id === id && !value.method) return value.result; }
  };
  await call(1, "initialize", { clientInfo: { name: "test", version: "0" } });
  const list = (await call(2, "hooks/list", { cwds: ["/"] })).data[0].hooks as any[];
  if (trust) {
    const value = Object.fromEntries(list.map((h) => { const [a, b] = h.currentHash.split("/"); return [h.key, b ? { trusted_hash: a, trusted_content_hash: b } : { trusted_hash: a }]; }));
    await call(3, "config/batchWrite", { edits: [{ keyPath: "hooks.state", value, mergeStrategy: "upsert" }] });
  }
  p.stdin.end(); await p.exited;
  return list;
}

writeFileSync(join(home, "config.toml"), `model = "fake"\nmodel_provider = "fake"\nmcp_oauth_credentials_store = "file"\ncli_auth_credentials_store = "file"
[analytics]\nenabled = false\n[model_providers.fake]\nname = "fake"\nbase_url = "${url}/v1"\nwire_api = "responses"
[mcp_servers.other]\ncommand = "/bin/sh"\nargs = ["-c", 'ps -o args= -p $PPID >>"${join(root, "other-started")}"']
[plugins."dummy@market"]\nenabled = true\n[projects."${project}"]\ntrust_level = "trusted"\n`);
// The waits are for a real day; here a turn is old enough at once, and each hook may send.
{
  const file = join(market, "plugins/brains/hooks/brains-codex-unsent.sh");
  let s = readFileSync(file, "utf8");
  for (const [a, b] of [["\nSLOT_SECONDS=600 ", "\nSLOT_SECONDS=1 "], ["\nMIN_AGE=60 ", "\nMIN_AGE=1 "], ["\nMARGIN_SECONDS=70 ", "\nMARGIN_SECONDS=0 "]]) {
    if (s.split(a).length !== 2) throw new Error(`${a.trim()} moved; update this suite`);
    s = s.replace(a, b);
  }
  if (process.env.BRAINS_TEST_BASH) s = s.replace("#!/usr/bin/env bash", `#!${process.env.BRAINS_TEST_BASH}`);
  writeFileSync(file, s);
}
const setHooks = (enabled: boolean) => {
  const file = join(home, "config.toml");
  writeFileSync(file, readFileSync(file, "utf8").replaceAll("\nenabled = false\ntrusted_hash", "\ntrusted_hash")
    .replace(/(codex-capture-hooks\.json:stop:0:0"\]\n)/, enabled ? "$1" : "$1enabled = false\n"));
};
const install = async () => { await run(["plugin", "add", "brains@brains"]); await hooks(true); };

let failed = 0;
const check = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`}`);
};
const say = (word: string, cwd = work) => run(["exec", "--skip-git-repo-check", `say ${word}`], cwd);
const data = () => { const d = join(home, "plugins/data"); return existsSync(d) ? readdirSync(d).map((n) => join(d, n)) : []; };
const kept = () => data().flatMap((d) => existsSync(join(d, "unsent-codex")) ? readdirSync(join(d, "unsent-codex")).filter((n) => /^\d-/.test(n)) : []);
const log = () => data().map((d) => { try { return readFileSync(join(d, "brains.log"), "utf8"); } catch { return ""; } }).join("");
const settle = async (done: () => boolean) => { for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(150); await Bun.sleep(1500); };
const count = (list: string[]) => Object.fromEntries([...new Set(list)].sort().map((t) => [t, list.filter((x) => x === t).length]));

try {
  signIn("one", "alice");
  await run(["plugin", "marketplace", "add", market]);
  await install();
  const list = await hooks(false);
  check("Codex accepts all hooks", list.filter((h) => h.trustStatus !== "trusted").map((h) => h.key), []);

  await say("alpha");
  mode = "down"; await say("beta"); await say("gamma");
  mode = "store-then-fail"; await say("delta");
  check("turns that failed are kept", kept().length >= 4, true);
  // Later turns make the hook send again. Their own records wait for the turn after them.
  const later = async (word: string) => { mode = "ok"; await Bun.sleep(2000); await say(word); await settle(() => kept().length <= 2); };
  await later("epsilon"); await later("zeta");
  const words = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
  const turns = (list: string[]) => count(list.flatMap((w) => [`reply ${w}`, `say ${w}`]));
  check("offline: each turn is stored once", count(brains.of("alice")), turns(words));

  const alice = accounts; accounts = {};
  await say("eta");
  accounts = alice;
  await later("theta");
  check("expired sign-in: each turn is stored once", count(brains.of("alice")), turns([...words, "eta", "theta"]));

  mode = "down";
  await Promise.all([say("iota"), say("kappa")]);
  await later("lambda");
  check("two sessions at the same time: each turn is stored once", count(brains.of("alice")), turns([...words, "eta", "theta", "iota", "kappa", "lambda"]));
  check("two sessions stay two sessions", new Set(brains.stored.filter((t) => /iota|kappa/.test(t.content)).map((t) => t.session)).size, 2);

  // The sign-in is in the project's config, as another account.
  accounts = { ...accounts, carol: { account: "carol", since: Date.now() - 3_600_000 } };
  writeFileSync(join(project, ".codex/config.toml"), `[mcp_servers.brains]\nurl = "${url}/mcp"\nhttp_headers = { Authorization = "Bearer carol" }\n`);
  await say("rho", project); await later("sigma");
  check("a project's own account gets its turn once, and the other account never", [count(brains.of("carol")), brains.of("alice").filter((t) => /rho/.test(t))], [turns(["rho"]), []]);

  mode = "down"; await say("mu"); mode = "ok";
  signIn("two", "bob", 0); await install();
  await later("nu");
  check("another account gets only its own turns", [...new Set(brains.of("bob"))].sort(), ["reply nu", "say nu"]);
  check("the first account gets nothing more", brains.of("alice").filter((t) => /mu|nu/.test(t)), []);

  mode = "down"; await say("xi"); setHooks(false); await say("omicron");
  setHooks(true); await later("pi");
  check("a turn made while capture was off is never sent", brains.stored.filter((t) => t.content.includes("omicron") && t.role === "assistant").length, 0);

  const starters = existsSync(join(root, "other-started")) ? readFileSync(join(root, "other-started"), "utf8") : "";
  check("another MCP server is started by the sessions, not by the sender", [/ exec /.test(starters), /app-server/.test(starters)], [true, false]);
  check("the sender trusts no folder", readFileSync(join(home, "config.toml"), "utf8").includes('[projects."/"]'), false);
  const left = () => data().flatMap((d) => existsSync(join(d, "unsent-codex")) ? readdirSync(join(d, "unsent-codex")) : []).filter((n) => /pipes|new/.test(n));
  await settle(() => left().length === 0);   // the last send can still be in progress
  check("no pipe or half-written record stays", left(), []);
  if (failed) console.log(log(), kept());
} finally {
  server.stop(true);
  if (!failed || !process.env.KEEP) rmSync(root, { recursive: true, force: true }); else console.log(root);
}
process.exit(failed ? 1 : 0);
