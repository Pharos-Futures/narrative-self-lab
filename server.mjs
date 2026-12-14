// Narrative Self Lab server: serves the page and proxies model calls so the Anthropic key stays on the server.
// The whole app is behind a password (APP_PASSCODE): nothing but the login page is served until signed in.
// Required env: ANTHROPIC_API_KEY, APP_PASSCODE.  Optional: DAILY_BUDGET_USD (default 15), MAX_CONCURRENT (default 6), PORT.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import Anthropic from "@anthropic-ai/sdk";
import { createSampler, MODELS } from "./lib/sample.mjs";

const core = createRequire(import.meta.url)("./public/core.js");
const PRICES = core.S().prices; // $ per million tokens [input, output], same table the Cost tab uses
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");

const PORT = Number(process.env.PORT) || 3000;
const PASSCODE = process.env.APP_PASSCODE || "";
const BUDGET = Number(process.env.DAILY_BUDGET_USD ?? 15);
const MAX_INFLIGHT = Number(process.env.MAX_CONCURRENT) || 6;

if (!process.env.ANTHROPIC_API_KEY) { console.error("ANTHROPIC_API_KEY is not set. Refusing to start."); process.exit(1); }
if (!PASSCODE) { console.error("APP_PASSCODE is not set. Refusing to start: a public app with a shared key must be gated."); process.exit(1); }
if (PASSCODE.length < 12 || new Set(PASSCODE).size < 6) { console.error("APP_PASSCODE is too weak: use at least 12 characters with at least 6 different ones (a long random one, e.g. `openssl rand -base64 24`). Refusing to start."); process.exit(1); }
if (PASSCODE.length < 20) console.warn("Warning: APP_PASSCODE is under 20 characters. A random 24+ character value is recommended.");

const sample = createSampler(Anthropic);
const sha = s => crypto.createHash("sha256").update(String(s)).digest();
const passOk = given => crypto.timingSafeEqual(sha(given || ""), sha(PASSCODE));

/* ---- spend tracking (in memory; resets on restart and at 00:00 UTC) ---- */
let day = new Date().toISOString().slice(0, 10), spent = 0, reserved = 0, inflight = 0;
function rollDay() { const d = new Date().toISOString().slice(0, 10); if (d !== day) { day = d; spent = 0; } }
function cost(tier, u) { const p = PRICES[tier] || PRICES.default; return ((u?.input_tokens || 0) * p[0] + (u?.output_tokens || 0) * p[1]) / 1e6; }
const budget = () => ({ spent: Math.round((spent + reserved) * 1000) / 1000, limit: BUDGET });
// Worst case for one call: the whole prompt (about 4 characters a token) plus max_tokens of output.
const worstCase = (tier, promptChars, maxTokens) => cost(tier, { input_tokens: Math.ceil(promptChars / 3), output_tokens: maxTokens });

/* ---- failed-login throttle ----
   Per client: 10 failures per 10 minutes is a hard stop. The client is the entry TRUST_PROXY_HOPS places from the right
   of X-Forwarded-For (default 1 = the address Railway's proxy appended, which a caller cannot forge); with 0 hops, or no
   header, it is the socket address.
   Globally: a token bucket of failed attempts. It holds FAIL_BURST (20) and refills one every ATTACK_SPACING_MS (30 s), so
   across everyone and over any long period at most 120 failed guesses an hour (plus the burst) are possible. Every failure
   spends a token. While the bucket is empty, login attempts are serialised, each leaving the queue ATTACK_SPACING_MS after
   the previous one (at most 10 waiting). The real password still works then, only slowly, so an attacker cannot lock the
   owners out, but when the bucket is empty during a sustained attack sign-in can answer "busy". The password's entropy
   (see the APP_PASSCODE checks at startup) is the actual defence; this keeps the guess rate low. */
const WINDOW = 600000;
const HOPS = Number(process.env.TRUST_PROXY_HOPS ?? 1);
const ATTACK_SPACING_MS = Number(process.env.LOGIN_ATTACK_SPACING_MS) || 30000;
const FAIL_BURST = 20;
const fails = new Map();
let tokens = FAIL_BURST, tokensAt = Date.now();
// On Railway the edge sets X-Real-IP to the client's address (docs.railway.com, Networking > Specs & Limits); a
// plain X-Forwarded-For was observed to be passed through unchanged there, so it cannot be trusted. Override with
// CLIENT_IP_HEADER (set it to an empty string to ignore headers and use the socket address).
const IP_HEADER = (process.env.CLIENT_IP_HEADER ?? (process.env.RAILWAY_ENVIRONMENT ? "x-real-ip" : "")).toLowerCase();
const clientIp = req => {
  if (IP_HEADER) {
    const v = String(req.headers[IP_HEADER] || "").split(",")[0].trim();
    if (v) return v;
  }
  const xs = (req.headers["x-forwarded-for"] || "").split(",").map(x => x.trim()).filter(Boolean);
  return HOPS > 0 && xs.length >= HOPS ? xs[xs.length - HOPS] : (req.socket.remoteAddress || "?");
};
function refill() { const now = Date.now(); tokens = Math.min(FAIL_BURST, tokens + (now - tokensAt) / ATTACK_SPACING_MS); tokensAt = now; }
function pruneFails() {
  const now = Date.now();
  for (const [k, v] of fails) if (now - v.t > WINDOW) fails.delete(k);
  while (fails.size > 5000) fails.delete(fails.keys().next().value);
}
// An attempt is RESERVED (client count + one global token) in a single synchronous block, after the body has been read
// and before anything else is awaited, and refunded only if the password turns out to be correct. Checking first and
// recording later would let a concurrent burst pass the check. The body is read first, with a 5 s deadline, so slow or
// idle connections never hold any shared slot.
let lane = Promise.resolve(), waiting = 0, nextSlot = 0;
async function slowLane() { // the caller has already checked waiting < 10
  waiting++;
  // The wait is worked out when this attempt reaches the front of the queue, not when it joins.
  const turn = lane.then(async () => {
    const wait = Math.max(0, nextSlot - Date.now());
    if (wait) await new Promise(r => setTimeout(r, wait));
    nextSlot = Date.now() + ATTACK_SPACING_MS;
  });
  lane = turn.catch(() => {});
  try { await turn; } finally { waiting--; }
}

const send = (res, code, obj, extra = {}) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...extra }); res.end(JSON.stringify(obj)); };
function readBody(req, max = 400000, timeoutMs = 0) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    if (timeoutMs) setTimeout(() => { if (!req.complete) { reject(Object.assign(new Error("request body timed out"), { status: 408 })); req.destroy(); } }, timeoutMs).unref();
    req.on("data", c => { n += c.length; if (n > max) { reject(Object.assign(new Error("body too large"), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/* ---- sessions: signed cookie id.exp.mac, valid 7 days. Changing APP_PASSCODE signs everyone out.
   Logging out revokes that session id (kept in memory until it would have expired; a restart forgets revocations,
   but the cookie still expires on its own). ---- */
const SESSION_DAYS = 7;
const sign = text => crypto.createHmac("sha256", PASSCODE).update("nsl-session|" + text).digest("hex");
const revoked = new Map(); // id -> exp
function newToken() {
  const id = crypto.randomBytes(16).toString("hex"), exp = Date.now() + SESSION_DAYS * 864e5;
  return `${id}.${exp}.${sign(id + "." + exp)}`;
}
function parseSession(req) {
  const m = /(?:^|;\s*)nsl_session=([^;]+)/.exec(req.headers.cookie || "");
  if (!m) return null;
  const [id, exp, mac] = m[1].split(".");
  if (!id || !exp || !mac || !(Number(exp) > Date.now())) return null;
  const want = sign(id + "." + exp);
  if (mac.length !== want.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return null;
  if (revoked.has(id)) return null;
  return { id, exp: Number(exp) };
}
const hasSession = req => !!parseSession(req);
function revoke(req) {
  const now = Date.now();
  for (const [k, v] of revoked) if (v < now) revoked.delete(k);
  const sess = parseSession(req);
  if (sess) revoked.set(sess.id, sess.exp);
}
const secure = req => (req.headers["x-forwarded-proto"] || "").split(",")[0] === "https";
const cookie = (req, value, maxAge) => `nsl_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure(req) ? "; Secure" : ""}`;
function authed(req, res) {
  if (hasSession(req)) return true;
  send(res, 401, { code: "not_granted", message: "Not signed in." });
  return false;
}
async function handleLogin(req, res) {
  const ip = clientIp(req);
  let body;
  try { body = JSON.parse(await readBody(req, 4000, 5000)); } catch (e) { return send(res, e.status || 400, { code: "bad_request", message: "Invalid or slow request." }); }
  // ---- check and reserve in one synchronous block ----
  pruneFails();
  let mine = fails.get(ip);
  if (mine && mine.n >= 10) return send(res, 429, { code: "rate_limited", message: "Too many wrong passwords. Try again in a few minutes." });
  refill();
  const fast = tokens >= 1;
  if (!fast && waiting >= 10) return send(res, 429, { code: "rate_limited", message: "Sign-in is busy. Try again in a moment." });
  if (mine) mine.n++; else { mine = { n: 1, t: Date.now() }; fails.set(ip, mine); }
  tokens -= 1; // every attempt spends from the one bucket, including queued ones, so it may go negative while the queue is in use
  const refund = () => {
    mine.n = Math.max(0, mine.n - 1); if (mine.n === 0 && fails.get(ip) === mine) fails.delete(ip);
    tokens = Math.min(FAIL_BURST, tokens + 1);
  };
  if (!fast) await slowLane();
  if (!passOk(body && body.password)) return send(res, 401, { code: "not_granted", message: "Wrong password." });
  refund(); // correct password: give the reservation back
  send(res, 200, { ok: true }, { "set-cookie": cookie(req, newToken(), SESSION_DAYS * 86400) });
}

async function handleSample(req, res) {
  if (!authed(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req)); } catch (e) { return send(res, e.status || 400, { code: "bad_request", message: "Invalid request body." }); }
  const { prompt, modelTier } = body;
  const tag = typeof body.tag === "string" && /^[\w@:.|\- ]{1,80}$/.test(body.tag) ? body.tag : "-"; // which condition or probe, for the log only
  const maxTokens = Math.min(16000, Math.max(256, Math.floor(Number(body.maxTokens) || 12000)));
  if (typeof prompt !== "string" || !prompt || prompt.length > 120000) return send(res, 400, { code: "bad_request", message: "Prompt missing or too long." });
  if (!MODELS[modelTier]) return send(res, 400, { code: "bad_request", message: "Unknown model tier." });
  rollDay();
  if (spent + reserved >= BUDGET) return send(res, 429, { code: "budget", message: `Today's spending cap ($${BUDGET}) has been reached. It resets at 00:00 UTC.`, budget: budget() });
  if (inflight >= MAX_INFLIGHT) return send(res, 429, { code: "rate_limited", message: "Server busy.", budget: budget() });
  inflight++;
  const hold = worstCase(modelTier, prompt.length, maxTokens);
  reserved += hold; // counted against the cap while the call runs
  // The upstream call is NOT aborted if the browser disconnects: it completes and its real usage is recorded below.
  let settled = false;
  try {
    const out = await sample(prompt, { modelTier, maxTokens });
    reserved -= hold; spent += cost(modelTier, out.usage); settled = true;
    send(res, 200, { ...out, budget: budget() });
  } catch (e) {
    const st = e.status;
    if (!settled) {
      reserved -= hold;
      // usage known -> bill that; an HTTP error from Anthropic was not billed; no status (network/timeout) -> unknown, so charge the worst case
      spent += e.usage ? cost(modelTier, e.usage) : (typeof st === "number" ? 0 : hold);
    }
    if (e.code === "refused") console.warn(`refused tier=${modelTier} tag=${tag} ${e.message}`);
    if (e.code === "refused") send(res, 422, { code: "refused", message: e.message, usage: e.usage, budget: budget() });
    else if (st === 401 || st === 403) { console.error("Upstream key rejected:", st); send(res, 502, { code: "upstream_auth", message: "The server's Anthropic key was rejected. Tell the app owner." }); }
    else if (st === 400 && /credit balance/i.test(e.message || "")) { console.error("Anthropic account is out of credit"); send(res, 402, { code: "billing", message: "The Anthropic account behind this app has no credit left. Add credits in the Anthropic Console (Plans & Billing), then run again." }); }
    else if (st === 429 || st === 529) send(res, 429, { code: "rate_limited", message: "Anthropic is rate limiting or overloaded.", budget: budget() });
    else { console.error("sample error:", st, e.message); send(res, 500, { code: "error", message: e.message || "Upstream error." }); }
  } finally { inflight--; }
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png" };
function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p === "/") p = "/index.html";
  if (p === "/login") p = "/login.html";
  const file = path.join(PUBLIC, path.normalize(p));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, { message: "Forbidden" });
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { message: "Not found" });
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "no-cache", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    res.end(data);
  });
}

const OPEN_FILES = new Set(["/login", "/login.html", "/login.js"]);
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://x").pathname;
    if (u === "/healthz") return send(res, 200, { ok: true });
    if (u === "/api/login" && req.method === "POST") return await handleLogin(req, res);
    if (u === "/api/logout" && req.method === "POST") { revoke(req); return send(res, 200, { ok: true }, { "set-cookie": cookie(req, "", 0) }); }
    if (OPEN_FILES.has(u) && (req.method === "GET" || req.method === "HEAD")) return serveStatic(req, res);
    if (!hasSession(req)) {
      if (u.startsWith("/api/")) return send(res, 401, { code: "not_granted", message: "Not signed in." });
      res.writeHead(302, { location: "/login", "cache-control": "no-store" }); return res.end();
    }
    if (u === "/api/config" && req.method === "GET") return send(res, 200, { server: true, models: MODELS });
    if (u === "/api/check" && req.method === "GET") { rollDay(); return send(res, 200, { ok: true, budget: budget() }); }
    if (u === "/api/sample" && req.method === "POST") return await handleSample(req, res);
    if (u.startsWith("/api/")) return send(res, 404, { message: "Not found" });
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { message: "Method not allowed" });
    serveStatic(req, res);
  } catch (e) { console.error(e); if (!res.headersSent) send(res, 500, { code: "error", message: "Server error." }); }
});
server.headersTimeout = 10000; server.requestTimeout = 30000; // cut off slow or idle senders (slowloris)
server.listen(PORT, () => console.log(`Narrative Self Lab on :${PORT} · daily cap $${BUDGET} · max ${MAX_INFLIGHT} concurrent`));
