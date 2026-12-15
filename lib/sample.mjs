// The one place that calls a model: OpenRouter's OpenAI-style chat endpoint. Used by server.mjs and smoke.mjs.
// Nothing about sampling is sent (no temperature etc.), so every model runs at its own defaults. A refusal or
// content-filter stop is returned as an error with code "refused" and recorded as a failed run, never silently retried
// on another model: that would blur a comparison between models.
export const base = () => (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/+$/, "");

// Providers report a rate limit in different shapes (HTTP 429, a 200 with an error body, a string code), so the wording counts too.
const RATE_RE = /rate.?limit|requests? per minute|too many requests|quota.*(minute|per)/i;
const isRate = (res, err, raw) => {
  if (res.ok && !err) return false; // a successful answer is never read for wording, whatever it says
  return res.status === 429 || Number(err && err.code) === 429 || /rate.?limit/i.test(String((err && err.code) || ""))
    || RATE_RE.test(String(err ? (err.message || (err.metadata && err.metadata.raw) || "") : (!res.ok && raw) || ""));
};

const REFUSAL_RE = /safety|refus|prohibited|blocklist|recitation|content_filter|spii|image_safety/i;
const LENGTH_RE = /max_tokens|length/i;

function fail(message, status, extra = {}) { return Object.assign(new Error(message), { status, ...extra }); }

/* Rate limits. A provider can cap how many calls one model takes per minute (a new account's cap is 20 requests a minute for a
   model). Arc learns that cap from the error, keeps each model under 80% of it from then on, and waits and retries when a call is
   still refused, so a run slows down instead of failing. Nothing about a model is blocked by this: calls only wait their turn. */
const WINDOW = 60000, MAX_WAIT = 150000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const lim = new Map(); // model -> { rpm: learned cap or 0, stamps: start times in the last minute, pauseUntil, tail: Promise, waiting }
const slot = m => { let s = lim.get(m); if (!s) lim.set(m, s = { rpm: 0, stamps: [], pauseUntil: 0, tail: Promise.resolve(), waiting: 0 }); return s; };
// Resolves when this model may take one more call. First come, first served. A wait is bounded: it ends with a 429 when it would run
// past its deadline, when too many calls are already queued for this model, or at once when the caller cancels (a closed browser
// tab). A call that gave up never takes a turn, so it never runs, and never costs, later.
const MAX_QUEUE = 120000, MAX_WAITERS = 40;
const limitErr = msg => Object.assign(new Error(msg), { status: 429, http: 429, code: "rate_limited" });
function pace(model, signal, deadline = Date.now() + MAX_QUEUE) {
  const s = slot(model);
  if (signal && signal.aborted) return Promise.reject(Object.assign(new Error("Cancelled."), { code: "aborted" }));
  if (s.waiting >= MAX_WAITERS) return Promise.reject(limitErr("Too many calls are waiting for this model's rate limit. Try again shortly."));
  s.waiting++;
  let gave_up = false, timer, onAbort;
  const turn = s.tail.then(async () => {
    for (;;) {
      if (gave_up) return;
      const now = Date.now();
      while (s.stamps.length && now - s.stamps[0] >= WINDOW) s.stamps.shift();
      let wait = Math.max(0, s.pauseUntil - now);
      if (!wait && s.rpm && s.stamps.length >= s.rpm) wait = s.stamps[0] + WINDOW - now + 50;
      if (!wait) { s.stamps.push(now); return; }
      if (now + wait > deadline) throw limitErr("This model is at its per-minute limit and the wait would be too long. Try again shortly.");
      await sleep(Math.min(wait, 5000));
    }
  });
  s.tail = turn.catch(() => {});
  const guard = new Promise((_, rej) => {
    timer = setTimeout(() => rej(limitErr("Waited too long for this model's rate limit. Try again shortly.")), Math.max(0, deadline - Date.now()));
    if (signal) { onAbort = () => rej(Object.assign(new Error("Cancelled."), { code: "aborted" })); signal.addEventListener("abort", onAbort, { once: true }); }
  });
  return Promise.race([turn, guard]).finally(() => { gave_up = true; s.waiting--; clearTimeout(timer); if (signal && onAbort) signal.removeEventListener("abort", onAbort); });
}
// What a rate-limit refusal tells us: the per-minute cap (if named) and how long to wait.
function learn(model, msg, retryAfterSec) {
  const s = slot(model), m = /(\d+)\s*(?:requests?|calls?)\s*(?:per|\/|a)\s*min/i.exec(String(msg || ""));
  if (m) { const cap = Math.max(1, Math.floor(Number(m[1]) * 0.8)); if (!s.rpm || cap < s.rpm) { s.rpm = cap; console.warn(`rate limit learned: ${model} ${m[1]} per minute, pacing at ${cap}`); } }
  const wait = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : (m ? WINDOW / 2 : 15000);
  s.pauseUntil = Math.max(s.pauseUntil, Date.now() + Math.min(wait, WINDOW));
}
export const rateLimits = () => [...lim].map(([model, s]) => ({ model, perMinute: s.rpm || null, waitingMs: Math.max(0, s.pauseUntil - Date.now()) }));

// getKey: a function returning the API key (read on every call, so changing the Railway variable needs no code change).
export function createSampler(getKey) {
  async function sample(prompt, { model, maxTokens, signal, thinking, paced } = {}) {
    const key = getKey();
    if (!key) throw fail("No OpenRouter key is set on the server.", 503, { code: "no_key" });
    const timeout = AbortSignal.timeout(280000), started = Date.now();
    if (!paced) await pace(model, signal);
    // The thinking limit is the same for every model (an effort level). A model that rejects it is called once without it and the
    // result says so (thinking: ""), so the record shows the limit was not applied.
    const body = { model, max_tokens: maxTokens || 12000, messages: [{ role: "user", content: prompt }], usage: { include: true } };
    let applied = "";
    if (thinking) { body.reasoning = { effort: thinking }; applied = thinking; }
    const send = async b => {
      const r = await fetch(base() + "/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer " + key, "content-type": "application/json", "x-title": "Arc" },
        body: JSON.stringify(b),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      });
      const t = await r.text();
      let d; try { d = JSON.parse(t); } catch { d = null; }
      return { res: r, raw: t, data: d };
    };
    let { res, raw, data } = await send(body);
    let err = data && data.error;
    // A rate-limit refusal is not billed and says nothing about the answer: wait, then ask again (not on another model).
    for (let tries = 0; isRate(res, err, raw) && tries < 6; tries++) {
      learn(model, (err && (err.message || (err.metadata && err.metadata.raw))) || raw, Number(res.headers.get("retry-after")));
      if (Date.now() - started + Math.max(0, slot(model).pauseUntil - Date.now()) > MAX_WAIT) break;
      await pace(model, signal, started + MAX_WAIT); // bounded: this call already holds a server slot
      ({ res, raw, data } = await send(body)); err = data && data.error;
    }
    if (applied && (!res.ok || err) && (res.status === 400 || Number(err && err.code) === 400) && /reasoning|effort|thinking/i.test(String((err && (err.message || JSON.stringify(err.metadata || ""))) || raw))) {
      delete body.reasoning; applied = "";
      ({ res, raw, data } = await send(body)); err = data && data.error;
    }
    if (!res.ok || err) {
      const status = isRate(res, err, raw) ? 429 : res.ok ? Number(err.code) || 502 : res.status;
      const msg = (err && (err.message || (err.metadata && err.metadata.raw))) || raw.slice(0, 200) || ("HTTP " + status);
      throw fail(String(msg).slice(0, 300), status);
    }
    const ch = data && data.choices && data.choices[0];
    if (!ch) throw fail("The model returned no answer.", 502, { code: "empty" });
    const msg = ch.message || {}, fr = ch.finish_reason || "", nfr = String(ch.native_finish_reason || "");
    const u = data.usage || {};
    const usage = { input_tokens: u.prompt_tokens || 0, output_tokens: u.completion_tokens || 0 };
    const cost = typeof u.cost === "number" ? u.cost : undefined;
    if (msg.refusal || fr === "content_filter" || REFUSAL_RE.test(nfr)) {
      const cat = nfr || fr || "refusal";
      throw Object.assign(new Error("The model declined this request (refusal, category: " + cat + ")."), { code: "refused", usage, cost });
    }
    const text = typeof msg.content === "string" ? msg.content : Array.isArray(msg.content) ? msg.content.map(p => p.text || "").join("") : "";
    if (!text.trim()) throw fail("The model returned an empty reply" + (fr ? " (finish: " + fr + ")" : "") + ".", 502, { code: "empty", usage, cost });
    return { text, truncated: fr === "length" || LENGTH_RE.test(nfr), usage, cost, modelApplied: data.model || model, thinking: applied };
  }
  sample.pace = pace;
  return sample;
}
