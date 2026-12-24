// Stub endpoints for tests/credential/run.ts.
//
// This runs as a SEPARATE PROCESS, and that is load-bearing rather than
// stylistic. Every assertion in the suite drives the hooks through spawnSync,
// which blocks the test process's event loop — so a stub served from inside
// that process could never answer the request it exists to answer. The suite
// would deadlock rather than fail, and a hang reports nothing at all.
//
// The ports are EPHEMERAL and reported back through a file. Fixed ports made
// the suite non-deterministic: a previous run's stubs are still bound for a
// moment after it exits, so the next run's listen() failed while its readiness
// probe was answered by the dying process — requests then landed in the old
// run's receipt log and assertions about "did this arrive" read zero. Two runs
// at once, which is all a CI runner has to do, produced the same thing. Letting
// the kernel choose removes the shared resource rather than timing around it.
//
// Usage: node stubs.js <hits-log> <ports-file>
const http = require("http"), net = require("net"), fs = require("fs");
const LOG = process.argv[2];
const PORTS = process.argv[3];
// The hook's question whose sign-in it has. Logged with a name of its own, so that a count
// of `/ingest/claude` is a count of turns.
const isQuestion = (req, body) => req.url === "/ingest/claude" && body === '{"probe":true}';
const log = (port, req, body) => fs.appendFileSync(LOG, JSON.stringify({
  port, method: req.method, path: isQuestion(req, body) ? "/question" : (req.url || "").split("?")[0],
  auth: req.headers.authorization || "", bodyLen: body.length,
}) + "\n");
const ready = {};
const announce = () => {
  if (Object.keys(ready).length !== 4) return;
  // Written whole and renamed: a reader polling for this file must never see a
  // half-written object and parse it as a port number.
  fs.writeFileSync(`${PORTS}.tmp`, JSON.stringify(ready));
  fs.renameSync(`${PORTS}.tmp`, PORTS);
};
const listen = (name, server, onListen) => {
  server.on("error", (e) => { process.stderr.write(`${name}: ${e.message}\n`); process.exit(1); });
  server.listen(0, "127.0.0.1", () => { ready[name] = server.address().port; (onListen || (() => {}))(); announce(); });
};
const mk = (name, handler) => {
  const server = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => { b += c; });
    req.on("end", () => {
      log(ready[name], req, b);
      const r = handler(isQuestion(req, b) ? "/question" : req.url || "", req.headers.authorization || "");
      res.writeHead(r.code, { "content-type": "application/json" });
      res.end(r.body);
    });
  });
  listen(name, server);
};
mk("primary", (p, auth) => {
  // The two refusals the real server tells apart by body: a token past its
  // life, and one it does not know.
  if (auth.startsWith("Bearer tok-expired")) return { code: 401, body: '{"error":"token expired","hint":"refresh"}' };
  if (auth.startsWith("Bearer tok-revoked")) return { code: 401, body: '{"error":"invalid token"}' };
  if (p === "/question") return { code: 200, body: JSON.stringify({ ok: true, account: "a".repeat(32) }) };
  if (p.startsWith("/forbidden")) return { code: 403, body: '{"error":"forbidden"}' };
  // Returns something the inbox engine must ACK, so a test can exercise the
  // acknowledgement path — and therefore its credential lease.
  if (p.startsWith("/inbox/ackable")) return { code: 200, body: JSON.stringify({ context_items: [{ kind: "k", key: "v" }], actions: [] }) };
  if (p.startsWith("/inbox/claude/devices")) return { code: 200, body: JSON.stringify({ device_id: "dev-1" }) };
  if (p.startsWith("/inbox/claude")) return { code: 200, body: JSON.stringify({ actions: [] }) };
  return { code: 200, body: '{"ok":true}' };
});
mk("other", () => ({ code: 200, body: '{"ok":true}' }));
// Valid headers plus a COMPLETE, parseable JSON prefix, then the socket dies.
// curl reports 200 for this, because the status is written the moment headers
// arrive — only its exit status reveals that the body never finished.
listen("truncator", net.createServer((s) => {
  s.on("data", () => {
    s.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 400\r\n\r\n");
    s.write('{"device_id":"d1"}');
    setTimeout(() => s.destroy(), 80);
  });
}));
// Accepts and never answers: the only way to show that a call site without its
// own ceiling would hang forever.
listen("blackhole", net.createServer(() => {}));
