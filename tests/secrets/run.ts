#!/usr/bin/env bun
// Contract test for the secret filter (plugins/brains/hooks/lib/brains-secrets.jq), run with the real jq.
// Every secret is invented and put together at run time, so no secret scanner flags this file.
//
// Run:   bun run tests/secrets/run.ts

import "../no-banners.ts";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const LIB = resolve(import.meta.dir, "..", "..", "plugins", "brains", "hooks", "lib");
const FAKE = "FAKEfake0", LONG = FAKE.repeat(4);

// [text, text that is sent]
const REMOVED: [string, string][] = [
  ["key " + "ghp_" + "F".repeat(36) + ".", "key [secret removed: github token]."],
  ["sk-" + "ant-" + "FAKE".repeat(6), "[secret removed: anthropic key]"],
  ["AKIA" + "FAKE".repeat(4), "[secret removed: aws key id]"],
  ["xoxb-" + "FAKE-".repeat(3) + "FAKE", "[secret removed: slack token]"],
  ["a\n-----BEGIN " + "PRIVATE KEY-----\n" + "FAKE".repeat(8) + "\n-----END " + "PRIVATE KEY-----\nb", "a\n[secret removed: private key]\nb"],
  [`Authorization: Bearer ${LONG}`, "Authorization: Bearer [secret removed: credential]"],
  [`postgres://app:${FAKE}@db/app`, "postgres://app:[secret removed: password]@db/app"],
  [`DB_PASSWORD="two words ${FAKE}"\nPORT=1`, 'DB_PASSWORD="[secret removed: password]"\nPORT=1'],
  [`{"password":"${FAKE}&x"}`, '{"password":"[secret removed: password]"}'],
  [`DB_PASSWORD=Xy7(${FAKE}`, "DB_PASSWORD=[secret removed: password]"],
  [`DB_PASSWORD=Abc123&${FAKE}\nPORT=1`, "DB_PASSWORD=[secret removed: password]\nPORT=1"],
  [`DB_PASSWORD='$ecret${FAKE}'`, "DB_PASSWORD='[secret removed: password]'"],
  [`AccountName=x;AccountKey=${FAKE}+/==;Version=1`, "AccountName=x;AccountKey=[secret removed: password];Version=1"],
  [`password: Example${FAKE}qWkZpTbXm`, "password: [secret removed: password]"],
  [`MYSQL_PWD=${FAKE} SECRET_KEY_BASE=${FAKE}`, "MYSQL_PWD=[secret removed: password] SECRET_KEY_BASE=[secret removed: password]"],
  [`Password: \r\n${FAKE}\r\nnext`, "Password: \r\n[secret removed: password]\r\nnext"],
  [`**Password:**\n\n\`${FAKE}\`\nDB_PASSWORD=\n${FAKE}`, "**Password:**\n\n`[secret removed: password]`\nDB_PASSWORD=\n[secret removed: password]"],
  [`api_key:\n\`\`\`\n${LONG}\n\`\`\``, "api_key:\n```\n[secret removed: api key]\n```"],
  [`The password is: ${FAKE}\nthe password is Kq7z${FAKE}\nThe access token is:\n${LONG}`, "The password is: [secret removed: password]\nthe password is [secret removed: password]\nThe access token is:\n[secret removed: api key]"],
  [`the password is **bTxKrWm${FAKE}\nAPI_KEY (read only) = ${LONG}`, "the password is **[secret removed: password]\nAPI_KEY (read only) = [secret removed: api key]"],
  [`password: %xK%q${FAKE}`, "password: [secret removed: password]"],
  [`Password (staging): ${FAKE}\nJWT_SECRET: ${"a3f1".repeat(16)}\nPasswort: ${FAKE}`, "Password (staging): [secret removed: password]\nJWT_SECRET: [secret removed: password]\nPasswort: [secret removed: password]"],
  [`| Password | ${FAKE} |\n\n| user | password |\r\n|---|---|\r\n| al | ${FAKE} |\r\n| bob | a\\|${FAKE} |`, "| Password | [secret removed: password] |\n\n| user | password |\r\n|---|---|\r\n| al | [secret removed: password] |\r\n| bob | [secret removed: password] |"],
  ["password: YourPassword2024", "password: [secret removed: password]"],
  [`const apiKey = "${LONG}";`, 'const apiKey = "[secret removed: api key]";'],
];
const KEPT = [
  "", "\n", "Hello 🙂 — 密码", "commit 921ac8fe4c0b2d7e6a5f4c3b2a1908f7e6d5c4b3",
  "id 550e8400-e29b-41d4-a716-446655440000", "data:image/png;base64," + "iVBORw0KGgo/+x1".repeat(200),
  "ssh-ed25519 " + "AAAAC3NzaC1lZDI1NTE5" + "Ab1".repeat(14), "0x52908400098527886E0F7030069857D2E4169EE7",
  "password: ChangeMe123", "api_key: ExampleKey123456789", "password: YourPassword123 password:\nChangeMe123",
  "Password:\nat least 12 characters", "Token:\nThe token is valid for 24 hours.", "DB_PASSWORD=\nDB_HOST=db1.example.com", "password:\n- min 8 characters",
  "the password is required, the password is SHA256-hashed", "Password (min 8 characters): required", "| password | varchar(255) | NOT NULL |",
  "password: %ProgramFiles%\\app1\\pw.txt PASSWORD=%DB_PASS1%&& run",
  "| SHOW_PASSWORD=false | hides the field |", "cat a | grep password | sha256sum | cut -c1", "a | b\\|c",
  "DB_PASSWORD=$DB_PASSWORD TOKEN=$(cat token)", "PWD=/home/x1 DB_PASSWORD=${VAR} password = getPassword1()", "const password = req.body.password;",
  'password: "Must be at least 8 characters"', "[secret removed: github token]",
];

let failed = 0;
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failed++;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : ` — ${JSON.stringify(detail).slice(0, 400)}`}`);
};
function filter(texts: string[]): string[] {
  const p = spawnSync("jq", ["-L", LIB, "-c", 'include "brains-secrets"; map(remove_secrets)'], { input: JSON.stringify(texts), encoding: "utf8", maxBuffer: 1 << 28 });
  if (p.status !== 0) throw new Error(p.stderr);
  return JSON.parse(p.stdout);
}

const once = filter(REMOVED.map(([text]) => text));
REMOVED.forEach(([, want], i) => check(`replaces: ${want.slice(0, 60)}`, once[i] === want, once[i]));
const kept = filter(KEPT);
KEPT.forEach((text, i) => check(`keeps: ${text.slice(0, 50)}`, kept[i] === text, kept[i]));
check("a second pass changes nothing", JSON.stringify(filter(once)) === JSON.stringify(once));

const line = "an ordinary line of about eighty characters, as most answers of a model have them\n";
const big = line.repeat(12_000) + REMOVED[0][0];
const t0 = performance.now();
const out = filter([big])[0];
check("filters a million characters in less than five seconds", out === line.repeat(12_000) + REMOVED[0][1] && performance.now() - t0 < 5_000, performance.now() - t0);

// Many secrets in a long text: jq counts each match from the start of its string. The best of three runs counts.
const env = "DB_PASSWORD=Xy7(kL9mQ2\n".repeat(10_000);
let best = Infinity;
for (let i = 0; i < 3 && best >= 5_000; i++) {
  const t1 = performance.now();
  const same = filter([env])[0] === "DB_PASSWORD=[secret removed: password]\n".repeat(10_000);
  best = same ? Math.min(best, performance.now() - t1) : Infinity;
}
check("filters ten thousand env lines in less than five seconds", best < 5_000, best);

// A long text is divided in parts, and no part may end between a label and the value on the next line.
const pairs = `Password: \n${FAKE}\n**Token:**\n\n${LONG}\n`.repeat(300);
check("replaces the value on the next line everywhere in a long text",
  filter([pairs])[0] === "Password: \n[secret removed: password]\n**Token:**\n\n[secret removed: api key]\n".repeat(300));

// jq is slow on many matches in one long string, so a long JSON line is divided between its objects.
const objects = Array.from({ length: 3_000 }, (_, i) => (i % 2 ? { user: "a", password: "abc&Def9ghij" } : { password: `${FAKE}&x`, user: "a" }));
const rows = filter([JSON.stringify(objects)])[0];
check("replaces each password of a long JSON line",
  rows === JSON.stringify(objects.map((o) => ({ ...o, password: "[secret removed: password]" }))), rows);

// Many separators after a label must not give the patterns many ways to read the text.
for (const label of ["Bearer ", "api_key: "]) for (const separator of ["_", ".", "-"]) {
  const text = label + `a${separator}`.repeat(4_000), began = performance.now();
  check(`is fast on many "${separator}" after "${label}"`, filter([text])[0] === text && performance.now() - began < 5_000, performance.now() - began);
}

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
