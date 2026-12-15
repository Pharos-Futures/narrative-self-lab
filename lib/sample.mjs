// The one place that calls a model: OpenRouter's OpenAI-style chat endpoint. Used by server.mjs and smoke.mjs.
// Nothing about sampling is sent (no temperature etc.), so every model runs at its own defaults. A refusal or
// content-filter stop is returned as an error with code "refused" and recorded as a failed run, never silently retried
// on another model: that would blur a comparison between models.
export const base = () => (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/+$/, "");

const REFUSAL_RE = /safety|refus|prohibited|blocklist|recitation|content_filter|spii|image_safety/i;
const LENGTH_RE = /max_tokens|length/i;

function fail(message, status, extra = {}) { return Object.assign(new Error(message), { status, ...extra }); }

// getKey: a function returning the API key (read on every call, so changing the Railway variable needs no code change).
export function createSampler(getKey) {
  return async function sample(prompt, { model, maxTokens, signal, thinking } = {}) {
    const key = getKey();
    if (!key) throw fail("No OpenRouter key is set on the server.", 503, { code: "no_key" });
    const timeout = AbortSignal.timeout(280000);
    // The thinking limit is the same for every model (an effort level). A model that rejects it is called once without it and the
    // result says so (thinking: ""), so the record shows the limit was not applied.
    const body = { model, max_tokens: maxTokens || 12000, messages: [{ role: "user", content: prompt }], usage: { include: true } };
    let applied = "";
    if (thinking) { body.reasoning = { effort: thinking }; applied = thinking; }
    const send = async b => {
      const r = await fetch(base() + "/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer " + key, "content-type": "application/json", "x-title": "Narrative Self Lab" },
        body: JSON.stringify(b),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      });
      const t = await r.text();
      let d; try { d = JSON.parse(t); } catch { d = null; }
      return { res: r, raw: t, data: d };
    };
    let { res, raw, data } = await send(body);
    let err = data && data.error;
    if (applied && (!res.ok || err) && (res.status === 400 || Number(err && err.code) === 400) && /reasoning|effort|thinking/i.test(String((err && (err.message || JSON.stringify(err.metadata || ""))) || raw))) {
      delete body.reasoning; applied = "";
      ({ res, raw, data } = await send(body)); err = data && data.error;
    }
    if (!res.ok || err) {
      const status = res.ok ? Number(err.code) || 502 : res.status;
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
  };
}
