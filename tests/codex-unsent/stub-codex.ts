// Stands in for the `codex` program. Compiled to a file with that name, because the hook looks
// for its Codex process in the process tree.
//   codex <any arguments>   runs the hook $STUB_HOOK with this process's stdin, as Codex does
//   codex app-server        speaks the part of the app-server protocol that the hook uses
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";

const state = () => JSON.parse(readFileSync(process.env.STUB_STATE!, "utf8"));
const note = (line: string) => appendFileSync(`${process.env.STUB_STATE}.log`, `${line}\n`);

if (process.argv[2] !== "app-server") {
  if (process.env.STUB_GONE) unlinkSync(process.execPath);   // as an upgrade does
  // Codex gives a hook its own process group and stops that group when the hook ends.
  const hook = Bun.spawn(["perl", "-e", "setpgrp; exec @ARGV", process.env.STUB_BASH ?? "bash", process.env.STUB_HOOK!], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  const code = await hook.exited;
  try { process.kill(-hook.pid, "SIGKILL"); } catch {}
  process.exit(code);
}

note(`start ${process.pid} ${process.cwd()}`);
let rest = "";
const say = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);
let connected: Promise<void> | undefined;   // a call waits for the connection, as in Codex
async function toolCall(m: any, s: any) {
  await connected;
  const p = m.params;
  if (p.server !== "brains" || p.tool !== "ingest_chat_turn" || p.threadId !== "thread-1") throw new Error("wrong call");
  const r = await fetch(`${s.url}/call`, { method: "POST", body: JSON.stringify({ signIn: s.signIn, args: p.arguments }) }).catch(() => undefined);
  if (!r?.ok) say({ id: m.id, error: { code: -32603, message: "failed to get client" } });
  else say({ id: m.id, result: await r.json() });
}
for await (const chunk of Bun.stdin.stream()) {
  rest += Buffer.from(chunk).toString("latin1");
  for (let n; (n = rest.indexOf("\n")) >= 0; ) {
    const m = JSON.parse(Buffer.from(rest.slice(0, n), "latin1").toString());
    rest = rest.slice(n + 1);
    if (m.id === undefined) continue;
    const s = state();
    note(`${m.method} ${m.method === "thread/start" ? JSON.stringify(m.params) : ""}`);
    if (s.hang === m.method) { await Bun.sleep(600_000); }
    say({ method: "note", params: { id: m.id, text: `"id":${m.id},` } });   // a notification that looks like an answer
    if (m.method === "hooks/list") {
      const hook = (event: string) => ({ key: `brains@brains:hooks/codex-capture-hooks.json:${event}:0:0`, enabled: s.enabled ?? true, trustStatus: s.trust ?? "trusted" });
      say({ id: m.id, result: { data: [s.broken ? { hooks: [], errors: [{ message: "bad config" }] } : { hooks: [hook("user_prompt_submit"), hook("stop")], errors: [] }] } });
    } else if (m.method === "config/read" && s.brokenFolder === m.params.cwd) say({ id: m.id, error: { code: -32603, message: "bad config" } });
    else if (m.method === "config/read") say({ id: m.id, result: { config: s.projects?.[m.params.cwd] ?? s.config ?? { mcp_servers: null, plugins: {} } } });
    else if (m.method === "thread/start" && s.onThread) { writeFileSync(s.onThread[0], s.onThread[1]); say({ id: m.id, result: { thread: { id: "thread-1" } } }); }
    else if (m.method === "thread/start") {
      const status = (name: string, status: string) => say({ method: "mcpServer/startupStatus/updated", params: { threadId: "thread-1", name, status } });
      if (s.earlyReady) status("brains", "ready");
      say({ id: m.id, result: { thread: { id: "thread-1" } } });
      if (s.earlyReady) continue;
      status("brains", "starting"); status("other", "ready");
      connected = Bun.sleep(s.connect ?? 0).then(() => status("brains", s.connectFails ? "failed" : "ready"));
    }
    else if (m.method === "mcpServer/tool/call") {
      void toolCall(m, s);   // Codex reads the next request during a call
    } else say({ id: m.id, result: {} });
  }
}
note("end");
