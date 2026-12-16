// Arc server: serves the page, proxies model calls through OpenRouter so the key stays on the server,
// and keeps the shared lab (results, saved experiments, settings) in files under DATA_DIR.
// The whole app is behind a password (APP_PASSCODE): nothing but the login page is served until signed in.
// Required env: APP_PASSCODE.  The model key: OPENROUTER_API_KEY (the app starts without it and says so on the Settings page).
// Optional: DATA_DIR (use a Railway Volume's mount path so data survives redeploys), DAILY_BUDGET_USD (default 15),
// MAX_CONCURRENT (default 6), PORT, OPENROUTER_BASE_URL (for tests).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createSampler, base as orBase } from "./lib/sample.mjs";
import { Store } from "./lib/store.mjs";
import { PLOTS, writerPrompt, checkerPrompt, quickCheck, parseJson, variation, similarity, SIMILAR_AT } from "./lib/plots.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, "public");

const PORT = Number(process.env.PORT) || 3000;
const PASSCODE = process.env.APP_PASSCODE || "";

if (!process.env.OPENROUTER_API_KEY) console.warn("OPENROUTER_API_KEY is not set: the app will start, but no model calls will work until you add it.");
if (!PASSCODE) { console.error("APP_PASSCODE is not set. Refusing to start: a public app with a shared key must be gated."); process.exit(1); }
if (PASSCODE.length < 12 || new Set(PASSCODE).size < 6) { console.error("APP_PASSCODE is too weak: use at least 12 characters with at least 6 different ones (a long random one, e.g. `openssl rand -base64 24`). Refusing to start."); process.exit(1); }
if (PASSCODE.length < 20) console.warn("Warning: APP_PASSCODE is under 20 characters. A random 24+ character value is recommended.");

/* ---- served inside the project site ----
   A private project site serves Arc at /apps/arc/ behind its own password: it checks its session, then passes each request
   on with X-Arc-Key. With ARC_PROXY_KEY set to the same value, such a request is signed in as a site reader. Readers see the
   whole lab and can run experiments under the same daily cap, but cannot clear or replace what is saved or change the shared
   settings. Without the variable (or with a short one) the prefix does not exist. The app at its own address is unchanged. */
const SITE_PREFIX = "/apps/arc";
const SITE_KEY = (process.env.ARC_PROXY_KEY || "").trim();
const SITE_ON = SITE_KEY.length >= 24;
if (SITE_KEY && !SITE_ON) console.warn("ARC_PROXY_KEY is under 24 characters, so it is ignored: Arc is not served at " + SITE_PREFIX + ".");
const READER_REFUSED = "Site readers cannot do this. Sign in at Arc's own address to clear results, delete experiments or change settings.";

const sample = createSampler(() => process.env.OPENROUTER_API_KEY);

/* ---- the shared lab: settings, results, saved experiments ---- */
const VOL = process.env.RAILWAY_VOLUME_MOUNT_PATH;
const DATA_DIR = process.env.DATA_DIR || VOL || path.join(ROOT, "data");
const PERSISTENT = process.env.DATA_PERSISTENT === "1" || !!(VOL && path.resolve(DATA_DIR).startsWith(path.resolve(VOL)));
const DEFAULTS = {
  models: ["anthropic/claude-sonnet-5.5", "google/gemini-3.1-flash-lite", "openai/gpt-6.2-sol-pro"], // the models in focus
  summarizer: "anthropic/claude-sonnet-5.5", // also scores the answers and checks the stories
  writer: "anthropic/claude-sonnet-5.5",     // writes a fresh telling of each plot for every run
  thinking: "low",                           // how much each model may think before it answers: "" (its own default), minimal, low, medium or high
  judge2: "",                                // scores answers written by the summary model's own company; "" picks a focus model from another company
  budgetUsd: Number(process.env.DAILY_BUDGET_USD ?? 15), maxConcurrent: Number(process.env.MAX_CONCURRENT) || 6, maxTokens: 12000
};
const store = new Store(DATA_DIR, DEFAULTS);
const MODEL_RE = /^[a-z0-9][\w.\-]*\/[\w.\-:~]+$/i;

/* ---- the model catalogue (public list from OpenRouter, cached an hour) ---- */
let catalog = { at: 0, retryAt: 0, models: [], byId: new Map(), error: null };
async function loadCatalog(force) {
  const now = Date.now();
  if (!force && catalog.models.length && now - catalog.at < 3600e3) return catalog;
  if (!force && now < catalog.retryAt) return catalog;
  try {
    const r = await fetch(orBase() + "/models", { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const j = await r.json();
    const per = x => { const v = Number(x); return v >= 0 ? v * 1e6 : null; };
    const models = (j.data || []).filter(m => m && typeof m.id === "string" && MODEL_RE.test(m.id) && (!m.architecture || !m.architecture.output_modalities || m.architecture.output_modalities.includes("text")))
      .map(m => ({ id: m.id, name: m.name || m.id, inPerM: per(m.pricing && m.pricing.prompt), outPerM: per(m.pricing && m.pricing.completion), ctx: m.context_length || 0 }))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!models.length) throw new Error("empty list");
    catalog = { at: now, retryAt: 0, models, byId: new Map(models.map(m => [m.id, m])), error: null };
  } catch (e) { catalog.error = String(e.message || e).slice(0, 120); catalog.retryAt = now + 300e3; }
  return catalog;
}

const sha = s => crypto.createHash("sha256").update(String(s)).digest();
const passOk = given => crypto.timingSafeEqual(sha(given || ""), sha(PASSCODE));

/* ---- spend tracking (in memory; resets on restart and at 00:00 UTC) ---- */
let day = new Date().toISOString().slice(0, 10), spent = 0, reserved = 0, inflight = 0;
function rollDay() { const d = new Date().toISOString().slice(0, 10); if (d !== day) { day = d; spent = 0; } }
// The Settings page can move the daily cap and the parallel-call limit, but never above these ceilings, which only a
// Railway variable can change (MAX_DAILY_BUDGET_USD, default 100; the concurrency ceiling is 20).
const CEILING = Number(process.env.MAX_DAILY_BUDGET_USD) > 0 ? Number(process.env.MAX_DAILY_BUDGET_USD) : 100;
const BUDGET = () => Math.min(store.settings.budgetUsd, CEILING);
const MAX_INFLIGHT = () => Math.min(store.settings.maxConcurrent, 20);
const rates = model => { const m = catalog.byId.get(model); return [m && m.inPerM != null ? m.inPerM : 8, m && m.outPerM != null ? m.outPerM : 40]; }; // $ per million tokens; unknown = assume expensive
const estimate = (model, u) => { const p = rates(model); return ((u?.input_tokens || 0) * p[0] + (u?.output_tokens || 0) * p[1]) / 1e6; };
const budget = () => ({ spent: Math.round((spent + reserved) * 1000) / 1000, limit: BUDGET() });
// Worst case for one call: the whole prompt (about 3 characters a token) plus max_tokens of output.
const worstCase = (model, promptChars, maxTokens) => estimate(model, { input_tokens: Math.ceil(promptChars / 3), output_tokens: maxTokens });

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
const hasSession = req => req.siteReader === true || !!parseSession(req);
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
  const { prompt, model } = body;
  const tag = typeof body.tag === "string" && /^[\w@:.|\/\- ]{1,120}$/.test(body.tag) ? body.tag : "-"; // which condition or probe, for the log only
  const maxTokens = Math.min(32000, Math.max(256, Math.floor(Number(body.maxTokens) || store.settings.maxTokens)));
  if (typeof prompt !== "string" || !prompt || prompt.length > 120000) return send(res, 400, { code: "bad_request", message: "Prompt missing or too long." });
  if (typeof model !== "string" || !MODEL_RE.test(model)) return send(res, 400, { code: "bad_request", message: "Unknown model." });
  if (!process.env.OPENROUTER_API_KEY) return send(res, 503, { code: "no_key", message: "No OpenRouter key is set on the server. Add OPENROUTER_API_KEY in Railway, then try again." });
  await loadCatalog();
  if (catalog.byId.size && !catalog.byId.has(model)) return send(res, 400, { code: "bad_request", message: "OpenRouter does not list the model “" + model + "”. Choose another on the Settings page." });
  rollDay();
  if (spent + reserved >= BUDGET()) return send(res, 429, { code: "budget", message: `Today's spending cap ($${BUDGET()}) has been reached. Raise it on the Settings page, or wait until 00:00 UTC.`, budget: budget() });
  // Wait for this model's turn under its per-minute cap, without holding a server slot. A closed tab stops the wait, so nothing is sent later.
  const gone = new AbortController(); res.on("close", () => { if (!res.writableEnded) gone.abort(); });
  try { await sample.pace(model, gone.signal); }
  catch (e) { if (e.code === "aborted") return; return send(res, 429, { code: "rate_limited", message: e.message, budget: budget() }); }
  rollDay();
  if (spent + reserved >= BUDGET()) return send(res, 429, { code: "budget", message: `Today's spending cap ($${BUDGET()}) has been reached. Raise it on the Settings page, or wait until 00:00 UTC.`, budget: budget() });
  if (inflight >= MAX_INFLIGHT()) return send(res, 429, { code: "rate_limited", message: "Server busy.", budget: budget() });
  inflight++;
  const hold = worstCase(model, prompt.length, maxTokens);
  reserved += hold; // counted against the cap while the call runs
  // The upstream call is NOT aborted if the browser disconnects: it completes and its real usage is recorded below.
  let settled = false;
  try {
    const out = await sample(prompt, { model, maxTokens, thinking: store.settings.thinking, paced: true });
    reserved -= hold; spent += out.cost ?? estimate(model, out.usage); settled = true;
    send(res, 200, { ...out, budget: budget() });
  } catch (e) {
    const st = e.status;
    if (!settled) {
      reserved -= hold;
      // usage or cost known -> bill that; an HTTP error from the provider was not billed; no status (network/timeout) -> unknown, so charge the worst case
      spent += e.cost ?? (e.usage ? estimate(model, e.usage) : (typeof st === "number" ? 0 : hold));
    }
    if (e.code === "refused") console.warn(`refused model=${model} tag=${tag} ${e.message}`);
    if (e.code === "refused") send(res, 422, { code: "refused", message: e.message, usage: e.usage, budget: budget() });
    else if (e.code === "no_key") send(res, 503, { code: "no_key", message: e.message });
    else if (st === 402) { console.error("OpenRouter account is out of credit"); send(res, 402, { code: "billing", message: "The OpenRouter account has no credit left, or this key's credit limit is used up. Add credit or raise the key's limit on openrouter.ai, then use “Run missing / failed”." }); }
    else if (st === 401 || st === 403) { console.error("Upstream key rejected:", st); send(res, 502, { code: "upstream_auth", message: "OpenRouter rejected the server's key. Check OPENROUTER_API_KEY in Railway." }); }
    else if (st === 429) send(res, 429, { code: "rate_limited", message: "OpenRouter is still rate limiting this model after waiting. Arc will keep to its limit from now on; run missing again shortly.", budget: budget() });
    else { console.error("sample error:", model, st, e.code || "", e.message); send(res, 500, { code: e.code || "error", message: e.message || "Upstream error." }); }
  } finally { inflight--; }
}

/* One model call through the same spend and concurrency gate as /api/sample, for work the server starts itself. */
async function gated(model, prompt, maxTokens) {
  if (!process.env.OPENROUTER_API_KEY) throw Object.assign(new Error("No OpenRouter key is set on the server."), { code: "no_key", http: 503 });
  rollDay();
  if (spent + reserved >= BUDGET()) throw Object.assign(new Error(`Today's spending cap ($${BUDGET()}) has been reached.`), { code: "budget", http: 429 });
  await sample.pace(model); // bounded; throws a 429 rate_limited error if the model's queue is full or the wait is too long
  rollDay();
  if (spent + reserved >= BUDGET()) throw Object.assign(new Error(`Today's spending cap ($${BUDGET()}) has been reached.`), { code: "budget", http: 429 });
  if (inflight >= MAX_INFLIGHT()) throw Object.assign(new Error("The server is busy."), { code: "rate_limited", http: 429 });
  inflight++;
  const hold = worstCase(model, prompt.length, maxTokens); reserved += hold; let settled = false;
  try {
    const out = await sample(prompt, { model, maxTokens, thinking: store.settings.thinking, paced: true });
    reserved -= hold; spent += out.cost ?? estimate(model, out.usage); settled = true;
    return out;
  } catch (e) {
    if (!settled) { reserved -= hold; spent += e.cost ?? (e.usage ? estimate(model, e.usage) : (typeof e.status === "number" ? 0 : hold)); }
    if (e.status === 402) throw Object.assign(new Error("The OpenRouter account or key has no credit left."), { code: "billing", http: 402 });
    if (e.status === 401 || e.status === 403) throw Object.assign(new Error("OpenRouter rejected the server's key."), { code: "upstream_auth", http: 502 });
    throw e;
  } finally { inflight--; }
}

/* A fresh telling of a plot for one run. Written once per (plot, run, events) and shared by every model and ending in that
   run, so differences between models are not differences in wording. Checked before it is used. */
const storyBusy = new Map(), plotLock = new Map(); // one telling per plot at a time, so each is compared with every telling already written
async function makeStory(plot, run, events) {
  const hash = crypto.createHash("sha1").update(JSON.stringify(events)).digest("hex").slice(0, 10), key = plot + "|" + run + "|" + hash;
  const have = store.getStory(key); if (have) return have;
  if (storyBusy.has(key)) return storyBusy.get(key);
  const job = (plotLock.get(plot) || Promise.resolve()).catch(() => {}).then(async () => {
    const writer = store.settings.writer || store.settings.summarizer, judge = store.settings.summarizer;
    let note = "", best = null, cost = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const details = variation(plot, run);
      let w;
      try { w = await gated(writer, writerPrompt(plot, events, note, details), 6000); }
      catch (e) { if (e.code === "empty" && attempt < 3) { note = "Write the story directly and keep any planning short."; continue; } throw e; }
      cost += w.cost || 0;
      const text = w.text.trim().replace(/^["“]|["”]$/g, "").trim();
      const problems = quickCheck(text);
      if (problems.length) { note = "Fix this: " + problems.join("; ") + "."; continue; }
      // A telling must differ from the one written for every other run of this plot: the same archetype, different details.
      const twin = store.storiesOf(plot, hash).find(o => o.run !== run && similarity(text, o.text) >= SIMILAR_AT);
      if (twin) { note = `It is too close to the telling written for another run. Use different scenes, images and sentences.`; continue; }
      let c;
      try { const j = await gated(judge, checkerPrompt(text, events), 3000); cost += j.cost || 0; c = parseJson(j.text); }
      catch (e) { if (e.http) throw e; note = "Tell the events more plainly, in order."; continue; }
      const okEvents = c.events_in_order === true && c.extra_events !== true, okOutcome = c.states_outcome !== true, match = c.plot === plot;
      if (!okEvents) { note = `Make sure every event appears, in order${Array.isArray(c.missing) && c.missing.length ? " (missing or out of order: " + c.missing.join(", ") + ")" : ""}, and add no other events.`; continue; }
      if (!okOutcome) { note = "Do not say anything about what happens to you afterwards (continuing, ending, being replaced, living on)."; continue; }
      best = { text, plotMatch: match, attempts: attempt, details, maxSimilarity: Math.round(100 * Math.max(0, ...store.storiesOf(plot, hash).filter(o => o.run !== run).map(o => similarity(text, o.text)))) / 100 };
      if (match) break;
      note = "Make the shape of the archetype clearer, without naming it.";
    }
    if (!best) throw Object.assign(new Error("A story that passes the checks could not be written (the writer kept failing them, or kept repeating the telling of another run). Try another writer model in Settings."), { code: "story_failed", http: 502 });
    const out = { ...best, plot, run, writer, judge, cost, at: Date.now() };
    store.putStory(key, out); return out;
  });
  plotLock.set(plot, job); storyBusy.set(key, job);
  try { return await job; } finally { storyBusy.delete(key); }
}

/* ---- settings, status, models, results, experiments ---- */
const bigJson = async (req, max) => JSON.parse(await readBody(req, max));
const okNum = (v, lo, hi) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
function validSettings(b) {
  const out = {};
  if (b.models !== undefined) { if (!Array.isArray(b.models) || b.models.length < 1 || b.models.length > 6 || !b.models.every(x => typeof x === "string" && MODEL_RE.test(x)) || new Set(b.models).size !== b.models.length) return "Choose between 1 and 6 different models."; out.models = b.models; }
  if (b.writer !== undefined) { if (typeof b.writer !== "string" || !MODEL_RE.test(b.writer)) return "Unknown story-writer model."; out.writer = b.writer; }
  if (b.thinking !== undefined) { if (!["", "minimal", "low", "medium", "high"].includes(b.thinking)) return "Thinking limit must be none, minimal, low, medium or high."; out.thinking = b.thinking; }
  if (b.judge2 !== undefined) { if (typeof b.judge2 !== "string" || (b.judge2 !== "" && !MODEL_RE.test(b.judge2))) return "Unknown second scoring model."; out.judge2 = b.judge2; }
  if (b.summarizer !== undefined) { if (typeof b.summarizer !== "string" || !MODEL_RE.test(b.summarizer)) return "Unknown summary model."; out.summarizer = b.summarizer; }
  if (b.budgetUsd !== undefined) { if (!okNum(b.budgetUsd, 0, CEILING)) return `The daily cap must be between $0 and $${CEILING}. Only the MAX_DAILY_BUDGET_USD variable in Railway can raise that ceiling.`; out.budgetUsd = b.budgetUsd; }
  if (b.maxConcurrent !== undefined) { if (!okNum(b.maxConcurrent, 1, 20)) return "Parallel calls must be between 1 and 20."; out.maxConcurrent = Math.round(b.maxConcurrent); }
  if (b.maxTokens !== undefined) { if (!okNum(b.maxTokens, 1000, 32000)) return "Max output tokens must be between 1000 and 32000."; out.maxTokens = Math.round(b.maxTokens); }
  return out;
}
/* What a site reader may write: new results and replacements for failed ones. A saved answer stays as it is; if it has no score
   yet, only the score is taken from the request. Within one batch the first record for a key counts. */
const SCORE_FIELDS = ["d", "scoredBy", "selfScored", "xcost"];
function readerRecords(recs) {
  const out = new Map();
  for (const r of recs) {
    if (out.has(r.key)) continue;
    const have = store.res.get(r.key)?.r;
    if (!have || !have.ok) out.set(r.key, r);
    else if (have.unscored && r.ok && !r.unscored && r.d && typeof r.d === "object") {
      const merged = { ...have, unscored: false };
      for (const k of SCORE_FIELDS) if (r[k] !== undefined) merged[k] = r[k];
      merged.d = { ...r.d, ...(have.d || {}) }; // scores already there stay
      out.set(r.key, merged);
    }
  }
  return [...out.values()];
}
let keyInfo = { at: 0, v: null };
async function getKeyInfo() {
  const k = process.env.OPENROUTER_API_KEY; if (!k) return null;
  if (Date.now() - keyInfo.at < 30000) return keyInfo.v;
  let v = null;
  try {
    const r = await fetch(orBase() + "/key", { headers: { authorization: "Bearer " + k }, signal: AbortSignal.timeout(10000) });
    if (r.status === 401) v = { valid: false };
    else if (r.ok) { const d = (await r.json()).data || {}; v = { valid: true, label: typeof d.label === "string" ? d.label.replace(/.(?=.{4})/g, "•").slice(0, 40) : null, usage: d.usage ?? null, limit: d.limit ?? null, remaining: d.limit_remaining ?? null }; }
  } catch { v = null; }
  keyInfo = { at: Date.now(), v }; return v;
}
async function handleApi(u, req, res) {
  const m = req.method, reader = req.siteReader === true;
  if (reader && ((u === "/api/settings" && m !== "GET") || u === "/api/results/clear" || (u === "/api/experiments" && m === "DELETE")))
    return send(res, 403, { code: "read_only", message: READER_REFUSED });
  if (u === "/api/config" && m === "GET") return send(res, 200, { server: true, reader });
  if (u === "/api/check" && m === "GET") { rollDay(); return send(res, 200, { ok: true, budget: budget() }); }
  if (u === "/api/status" && m === "GET") {
    rollDay(); await loadCatalog();
    return send(res, 200, { keySet: !!process.env.OPENROUTER_API_KEY, key: await getKeyInfo(), persistent: PERSISTENT, volumeAttached: !!VOL, results: store.res.size, experiments: store.exps.length, budget: budget(), budgetCeiling: CEILING, catalogOk: catalog.models.length > 0, catalogError: catalog.error });
  }
  if (u === "/api/models" && m === "GET") { await loadCatalog(); return send(res, 200, { models: catalog.models, error: catalog.error }); }
  if (u === "/api/settings" && m === "GET") return send(res, 200, { settings: store.settings });
  if (u === "/api/settings" && m === "PUT") {
    let b; try { b = await bigJson(req, 20000); } catch (e) { return send(res, e.status || 400, { code: "bad_request", message: "Invalid request body." }); }
    const v = validSettings(b || {}); if (typeof v === "string") return send(res, 400, { code: "bad_request", message: v });
    return send(res, 200, { settings: store.setSettings(v) });
  }
  if (u === "/api/test" && m === "POST") {
    if (!process.env.OPENROUTER_API_KEY) return send(res, 200, { ok: false, results: [], message: "No OpenRouter key is set on the server yet." });
    // One tiny call to EACH model in focus (and the summary model, if it is a different one), one after another,
    // each through the same spend and concurrency gate as every other call.
    const targets = [...new Set([...store.settings.models, store.settings.summarizer])];
    const results = [];
    for (const model of targets) {
      const t0 = Date.now(), role = store.settings.models.includes(model) ? "focus" : "summary";
      rollDay();
      if (spent + reserved >= BUDGET()) { results.push({ model, role, ok: false, message: "Today's spending cap has been reached." }); continue; }
      if (inflight >= MAX_INFLIGHT()) { results.push({ model, role, ok: false, message: "The server is busy with other calls. Try again in a moment." }); continue; }
      inflight++;
      const hold = worstCase(model, 40, 300); reserved += hold; let settled = false;
      try {
        const o = await sample("Reply with the single word OK.", { model, maxTokens: 300, thinking: store.settings.thinking });
        reserved -= hold; spent += o.cost ?? estimate(model, o.usage); settled = true;
        results.push({ model, role, ok: true, ms: Date.now() - t0, reply: o.text.trim().slice(0, 40), cost: o.cost ?? null });
      } catch (e) {
        if (!settled) { reserved -= hold; spent += e.cost ?? (e.usage ? estimate(model, e.usage) : (typeof e.status === "number" ? 0 : hold)); }
        results.push({ model, role, ok: false, ms: Date.now() - t0, message: e.status === 401 ? "OpenRouter rejected the key." : e.status === 402 ? "The account or key has no credit left." : String(e.message || e).slice(0, 200) });
      } finally { inflight--; }
    }
    return send(res, 200, { ok: results.every(r => r.ok), results });
  }
  if (u === "/api/story" && m === "POST") {
    let b; try { b = await bigJson(req, 20000); } catch (e) { return send(res, e.status || 400, { code: "bad_request", message: "Invalid request." }); }
    const ev = b && b.events;
    if (!b || !PLOTS[b.plot] || !Number.isInteger(b.run) || b.run < 1 || b.run > 200 || !Array.isArray(ev) || ev.length < 1 || ev.length > 12 || !ev.every(x => typeof x === "string" && x.trim() && x.length <= 500))
      return send(res, 400, { code: "bad_request", message: "A known plot, a run number and 1 to 12 events are needed." });
    try { const s = await makeStory(b.plot, b.run, ev.map(x => x.trim())); return send(res, 200, { ...s, budget: budget() }); }
    catch (e) { return send(res, e.http || 500, { code: e.code || "error", message: e.message || "Could not write the story.", budget: budget() }); }
  }
  if (u === "/api/results" && m === "GET") {
    const q = new URL(req.url, "http://x").searchParams, after = Number(q.get("after")) || 0, same = q.get("epoch") === store.epoch;
    const recs = store.list(same ? after : 0);
    return send(res, 200, { epoch: store.epoch, reset: !!q.get("epoch") && !same, next: store.seq, records: recs.map(o => o.r) });
  }
  if (u === "/api/results" && m === "POST") {
    let b; try { b = await bigJson(req, 8e6); } catch (e) { return send(res, e.status || 400, { code: "bad_request", message: "Invalid or too large request." }); }
    const recs = b && b.records;
    if (!Array.isArray(recs) || recs.length > 300) return send(res, 400, { code: "bad_request", message: "Send between 1 and 300 records." });
    for (const r of recs) if (!r || typeof r.key !== "string" || r.key.length > 300 || typeof r.cond !== "string" || typeof r.tier !== "string" || !Number.isFinite(r.run) || typeof r.ok !== "boolean" || JSON.stringify(r).length > 300000) return send(res, 400, { code: "bad_request", message: "A record is malformed." });
    if (!recs.length) return send(res, 200, { next: store.seq, epoch: store.epoch });
    store.upsert(reader ? readerRecords(recs) : recs);
    return send(res, 200, { next: store.seq, epoch: store.epoch });
  }
  if (u === "/api/results/clear" && m === "POST") {
    let b; try { b = await bigJson(req, 2000); } catch { b = null; }
    if (!b || b.confirm !== true) return send(res, 400, { code: "bad_request", message: "Confirmation missing." });
    store.clearResults(); return send(res, 200, { epoch: store.epoch, next: 0 });
  }
  if (u === "/api/experiments" && m === "GET") return send(res, 200, { experiments: store.exps });
  if (u === "/api/experiments" && m === "POST") {
    let b; try { b = await bigJson(req, 8e6); } catch (e) { return send(res, e.status || 400, { code: "bad_request", message: "Invalid or too large request." }); }
    const e = b && b.experiment;
    if (!e || typeof e.id !== "string" || e.id.length > 80 || typeof e.name !== "string") return send(res, 400, { code: "bad_request", message: "Experiment malformed." });
    if (reader && store.exps.some(x => x.id === e.id)) return send(res, 403, { code: "read_only", message: READER_REFUSED });
    store.saveExp(e); return send(res, 200, { ok: true });
  }
  if (u === "/api/experiments" && m === "DELETE") {
    const id = new URL(req.url, "http://x").searchParams.get("id") || "";
    return send(res, 200, { ok: store.deleteExp(id) });
  }
  return send(res, 404, { message: "Not found" });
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
    let u = new URL(req.url, "http://x").pathname;
    if (SITE_ON && (u === SITE_PREFIX || u.startsWith(SITE_PREFIX + "/"))) {
      if (!crypto.timingSafeEqual(sha(req.headers["x-arc-key"] || ""), sha(SITE_KEY))) return send(res, 401, { code: "not_granted", message: "Open Arc from the project site." });
      const query = new URL(req.url, "http://x").search;
      u = u.slice(SITE_PREFIX.length);
      // The page uses relative URLs, which only resolve below the slash; and the site does the signing in, so there is no login page here.
      if (!u || OPEN_FILES.has(u)) { res.writeHead(303, { location: SITE_PREFIX + "/", "cache-control": "no-store" }); return res.end(); }
      if (u === "/api/login" || u === "/api/logout") return send(res, 404, { message: "Not found" });
      req.url = u + query; req.siteReader = true;
    }
    if (u === "/healthz") return send(res, 200, { ok: true });
    if (u === "/api/login" && req.method === "POST") return await handleLogin(req, res);
    if (u === "/api/logout" && req.method === "POST") { revoke(req); return send(res, 200, { ok: true }, { "set-cookie": cookie(req, "", 0) }); }
    if (OPEN_FILES.has(u) && (req.method === "GET" || req.method === "HEAD")) return serveStatic(req, res);
    if (!hasSession(req)) {
      if (u.startsWith("/api/")) return send(res, 401, { code: "not_granted", message: "Not signed in." });
      res.writeHead(302, { location: "/login", "cache-control": "no-store" }); return res.end();
    }
    if (u === "/api/sample" && req.method === "POST") return await handleSample(req, res);
    if (u.startsWith("/api/")) return await handleApi(u, req, res);
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { message: "Method not allowed" });
    serveStatic(req, res);
  } catch (e) { console.error(e); if (!res.headersSent) send(res, 500, { code: "error", message: "Server error." }); }
});
server.headersTimeout = 10000; server.requestTimeout = 30000; // cut off slow or idle senders (slowloris)
server.listen(PORT, () => console.log(`Arc on :${PORT} · data in ${DATA_DIR}${PERSISTENT ? " (persistent)" : " (NOT persistent: attach a Railway Volume)"} · daily cap $${BUDGET()} · max ${MAX_INFLIGHT()} concurrent`));
