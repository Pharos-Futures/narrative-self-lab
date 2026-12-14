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

const sample = createSampler(Anthropic);
const sha = s => crypto.createHash("sha256").update(String(s)).digest();
const passOk = given => crypto.timingSafeEqual(sha(given || ""), sha(PASSCODE));

/* ---- spend tracking (in memory; resets on restart and at 00:00 UTC) ---- */
let day = new Date().toISOString().slice(0, 10), spent = 0, inflight = 0;
function rollDay() { const d = new Date().toISOString().slice(0, 10); if (d !== day) { day = d; spent = 0; } }
function cost(tier, u) { const p = PRICES[tier] || PRICES.default; return ((u?.input_tokens || 0) * p[0] + (u?.output_tokens || 0) * p[1]) / 1e6; }
const budget = () => ({ spent: Math.round(spent * 1000) / 1000, limit: BUDGET });

/* ---- failed-passcode throttle: 10 failures per 10 minutes per client ---- */
const fails = new Map();
const clientIp = req => (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "?";
function throttled(ip) { const f = fails.get(ip); return f && f.n >= 10 && Date.now() - f.t < 600000; }
function noteFail(ip) { const f = fails.get(ip); if (!f || Date.now() - f.t > 600000) fails.set(ip, { n: 1, t: Date.now() }); else f.n++; }

const send = (res, code, obj, extra = {}) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", ...extra }); res.end(JSON.stringify(obj)); };
function readBody(req, max = 400000) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on("data", c => { n += c.length; if (n > max) { reject(Object.assign(new Error("body too large"), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/* ---- sessions: signed cookie, valid 7 days. Changing APP_PASSCODE signs everyone out. ---- */
const SESSION_DAYS = 7;
const sign = exp => crypto.createHmac("sha256", PASSCODE).update("nsl-session|" + exp).digest("hex");
function newToken() { const exp = Date.now() + SESSION_DAYS * 864e5; return exp + "." + sign(exp); }
function hasSession(req) {
  const m = /(?:^|;\s*)nsl_session=([^;]+)/.exec(req.headers.cookie || "");
  if (!m) return false;
  const [exp, mac] = m[1].split(".");
  if (!exp || !mac || !(Number(exp) > Date.now())) return false;
  const want = sign(exp);
  return mac.length === want.length && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want));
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
  if (throttled(ip)) return send(res, 429, { code: "rate_limited", message: "Too many wrong passwords. Try again in a few minutes." });
  let body; try { body = JSON.parse(await readBody(req, 4000)); } catch (e) { return send(res, 400, { code: "bad_request", message: "Invalid request." }); }
  if (!passOk(body && body.password)) { noteFail(ip); return send(res, 401, { code: "not_granted", message: "Wrong password." }); }
  fails.clear();
  send(res, 200, { ok: true }, { "set-cookie": cookie(req, newToken(), SESSION_DAYS * 86400) });
}

async function handleSample(req, res) {
  if (!authed(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req)); } catch (e) { return send(res, e.status || 400, { code: "bad_request", message: "Invalid request body." }); }
  const { prompt, modelTier } = body;
  const maxTokens = Math.min(16000, Math.max(256, Math.floor(Number(body.maxTokens) || 12000)));
  if (typeof prompt !== "string" || !prompt || prompt.length > 120000) return send(res, 400, { code: "bad_request", message: "Prompt missing or too long." });
  if (!MODELS[modelTier]) return send(res, 400, { code: "bad_request", message: "Unknown model tier." });
  rollDay();
  if (spent >= BUDGET) return send(res, 429, { code: "budget", message: `Today's spending cap ($${BUDGET}) has been reached. It resets at 00:00 UTC.`, budget: budget() });
  if (inflight >= MAX_INFLIGHT) return send(res, 429, { code: "rate_limited", message: "Server busy.", budget: budget() });
  inflight++;
  const ac = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ac.abort(); });
  try {
    const out = await sample(prompt, { modelTier, maxTokens, signal: ac.signal });
    spent += cost(modelTier, out.usage);
    send(res, 200, { ...out, budget: budget() });
  } catch (e) {
    if (e.usage) spent += cost(modelTier, e.usage);
    const st = e.status;
    if (e.code === "refused") send(res, 422, { code: "refused", message: e.message, usage: e.usage, budget: budget() });
    else if (st === 401 || st === 403) { console.error("Upstream key rejected:", st); send(res, 502, { code: "upstream_auth", message: "The server's Anthropic key was rejected. Tell the app owner." }); }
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
http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://x").pathname;
    if (u === "/healthz") return send(res, 200, { ok: true });
    if (u === "/api/login" && req.method === "POST") return await handleLogin(req, res);
    if (u === "/api/logout" && req.method === "POST") return send(res, 200, { ok: true }, { "set-cookie": cookie(req, "", 0) });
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
}).listen(PORT, () => console.log(`Narrative Self Lab on :${PORT} · daily cap $${BUDGET} · max ${MAX_INFLIGHT} concurrent`));
