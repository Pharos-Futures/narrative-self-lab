// Arc served inside the project site at /apps/arc/ (X-Arc-Key). Starts the real server on a throwaway data directory;
// OpenRouter is pointed at a closed port, so nothing here can call a model.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const KEY = "site-key-".repeat(4), PASS = "correct horse battery 42";
const running = [];
async function start(env) {
  const port = 20000 + Math.floor(Math.random() * 20000), dir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-test-"));
  const p = spawn(process.execPath, ["server.mjs"], { cwd: ROOT, stdio: "ignore", env: { PATH: process.env.PATH, PORT: String(port), DATA_DIR: dir, APP_PASSCODE: PASS, OPENROUTER_BASE_URL: "http://127.0.0.1:9", ...env } });
  running.push([p, dir]);
  const at = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(at + "/healthz")).ok) return at; } catch { /* not up yet */ } await new Promise(r => setTimeout(r, 50)); }
  throw new Error("server did not start");
}
let at, owner;
const site = (p, o = {}) => fetch(at + "/apps/arc" + p, { redirect: "manual", ...o, headers: { "x-arc-key": KEY, "content-type": "application/json", ...o.headers } });
const own = (p, o = {}) => fetch(at + p, { redirect: "manual", ...o, headers: { cookie: owner, "content-type": "application/json" } });
const body = (method, o) => ({ method, body: JSON.stringify(o) });
const rec = (key, over = {}) => ({ key, cond: "none", tier: "a/b", run: 1, ok: true, q: { x: "first" }, ...over });
const saved = async key => (await (await own("/api/results?after=0")).json()).records.find(r => r.key === key);

before(async () => {
  at = await start({ ARC_PROXY_KEY: KEY });
  const r = await fetch(at + "/api/login", { ...body("POST", { password: PASS }), headers: { "content-type": "application/json" } });
  owner = r.headers.get("set-cookie").split(";")[0];
});
after(() => { for (const [p, dir] of running) { p.kill(); fs.rmSync(dir, { recursive: true, force: true }); } });

test("the key opens the app below the prefix, and only there", async () => {
  assert.equal((await site("/")).status, 200);
  assert.deepEqual(await (await site("/api/config")).json(), { server: true, reader: true });
  for (const key of ["", "wrong", KEY + "x"]) for (const p of ["/", "/api/results", "/app.js"])
    assert.equal((await site(p, { headers: { "x-arc-key": key } })).status, 401, key + p);
  const root = await fetch(at + "/", { redirect: "manual", headers: { "x-arc-key": KEY } });
  assert.equal(root.status, 302); // the header means nothing outside the prefix
  assert.equal((await fetch(at + "/api/results", { headers: { "x-arc-key": KEY } })).status, 401);
  assert.equal((await fetch(at + "/apps/arc/api/results", { headers: { cookie: owner } })).status, 401); // nor does Arc's own cookie inside it
});

test("the bare prefix and the login page lead to the app", async () => {
  for (const p of ["", "/login", "/login.html"]) { const r = await site(p); assert.equal(r.status, 303); assert.equal(r.headers.get("location"), "/apps/arc/"); }
  assert.equal((await site("/api/login", body("POST", { password: PASS }))).status, 404);
  const out = await site("/..%2f..%2fserver.mjs");
  assert.ok([403, 404].includes(out.status)); assert.doesNotMatch(await out.text(), /createServer/);
});

test("the page asks only for relative addresses", () => {
  for (const f of fs.readdirSync(path.join(ROOT, "public"))) {
    const s = fs.readFileSync(path.join(ROOT, "public", f), "utf8");
    assert.doesNotMatch(s, /["'`]\/(api|login)\b|(?:src|href)=["']\/(?!\/)/, f);
  }
});

test("a reader cannot change settings, clear results or delete and replace experiments", async () => {
  const exp = { id: "e1", name: "Kept", RES: [] };
  assert.equal((await own("/api/experiments", body("POST", { experiment: exp }))).status, 200);
  const before = await (await own("/api/settings")).json();
  for (const [p, o] of [["/api/settings", body("PUT", { budgetUsd: 99 })], ["/api/results/clear", body("POST", { confirm: true })],
    ["/api/experiments?id=e1", { method: "DELETE" }], ["/api/experiments", body("POST", { experiment: { ...exp, name: "Replaced" } })]]) {
    const r = await site(p, o); assert.equal(r.status, 403, p); assert.equal((await r.json()).code, "read_only");
  }
  assert.deepEqual(await (await own("/api/settings")).json(), before);
  assert.deepEqual((await (await own("/api/experiments")).json()).experiments, [exp]);
  assert.equal((await site("/api/experiments", body("POST", { experiment: { id: "e2", name: "New", RES: [] } }))).status, 200);
});

test("a reader adds results but does not replace finished ones", async () => {
  await own("/api/results", body("POST", { records: [rec("done"), rec("unscored", { unscored: true }), rec("failed", { ok: false })] }));
  const r = await site("/api/results", body("POST", { records: ["done", "unscored", "failed", "new"].map(k => rec(k, { q: { x: "second" } })) }));
  assert.equal(r.status, 200);
  assert.equal((await saved("done")).q.x, "first");
  for (const k of ["failed", "new"]) assert.equal((await saved(k)).q.x, "second", k);
  await own("/api/results", body("POST", { records: [rec("done", { q: { x: "owner" } })] }));
  assert.equal((await saved("done")).q.x, "owner"); // the owner still can
});

test("no key, or a short one: the prefix does not exist", async () => {
  for (const env of [{}, { ARC_PROXY_KEY: "short" }]) {
    const other = await start(env);
    for (const key of ["", "short"]) {
      const r = await fetch(other + "/apps/arc/api/results", { redirect: "manual", headers: { "x-arc-key": key } });
      assert.equal(r.status, 302); assert.equal(r.headers.get("location"), "/login"); // an unknown path, signed out
    }
  }
});

test("a reader can score a saved answer but not alter it, even within one batch", async () => {
  await own("/api/results", body("POST", { records: [rec("s1", { unscored: true, d: { rate: { choice: "3" } } }), rec("s2", { unscored: true })] }));
  await site("/api/results", body("POST", { records: [
    rec("s1", { cond: "forged", q: { x: "forged" }, d: { self: { choice: "a" }, rate: { choice: "5" } }, unscored: false, scoredBy: "c/d" }),
    rec("s2", { q: { x: "forged" }, unscored: true }), rec("s2", { ok: false }),
    rec("n1"), rec("n1", { q: { x: "again" } })] }));
  const s1 = await saved("s1");
  assert.equal(s1.q.x, "first"); assert.equal(s1.cond, "none"); assert.equal(s1.unscored, false); assert.equal(s1.scoredBy, "c/d");
  assert.deepEqual(s1.d, { rate: { choice: "3" }, self: { choice: "a" } });
  assert.deepEqual(await saved("s2"), rec("s2", { unscored: true }));
  assert.equal((await saved("n1")).q.x, "first");
  await site("/api/results", body("POST", { records: [rec("s1", { d: { self: { choice: "b" } } })] }));
  assert.equal((await saved("s1")).d.self.choice, "a"); // scored now, so finished
});
