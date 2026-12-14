// The one place that calls the Anthropic API. Used by server.mjs and smoke.mjs.
// Sampling parameters are not sent (the newest models reject them). Refusal fallbacks are deliberately
// NOT enabled: they would silently swap in another model inside a model comparison, so a refusal is
// returned as an error and recorded as a failed run.
import { createRequire } from "node:module";
const { MODELS } = createRequire(import.meta.url)("../public/core.js");
export { MODELS };

export function createSampler(Anthropic, apiKey) {
  const client = new Anthropic(apiKey ? { apiKey } : {});
  return async function sample(prompt, { modelTier, maxTokens, signal } = {}) {
    const model = MODELS[modelTier] || MODELS.default;
    const res = await client.messages.create(
      { model, max_tokens: maxTokens || 12000, messages: [{ role: "user", content: prompt }] },
      { signal }
    );
    if (res.stop_reason === "refusal") {
      const d = res.stop_details, cat = d && (d.category || d.type || JSON.stringify(d));
      throw Object.assign(new Error("The model declined this request (refusal" + (cat ? ", category: " + cat : "") + ")."), { code: "refused", usage: res.usage });
    }
    const text = (res.content || []).filter(b => b.type === "text").map(b => b.text).join("");
    return { text, truncated: res.stop_reason === "max_tokens", usage: res.usage, modelApplied: res.model };
  };
}
