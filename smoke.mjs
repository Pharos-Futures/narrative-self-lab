// Smoke test: sends real prompts from the app to OpenRouter, 1 run each, and checks that replies parse and
// every question is answered. Stories for the seven plots are normally written per run by the server; here a fixed sentence stands in so the
// check stays cheap. Costs a few cents.
//   OPENROUTER_API_KEY=sk-or-... node smoke.mjs        (5 conditions x the default models)
//   SMOKE_FULL=1 OPENROUTER_API_KEY=... node smoke.mjs   (every default condition x the models)
//   SMOKE_MODELS=anthropic/claude-sonnet-5.5,openai/gpt-6.2-sol-pro OPENROUTER_API_KEY=... node smoke.mjs
import { createRequire } from "node:module";
import { createSampler } from "./lib/sample.mjs";
const core = createRequire(import.meta.url)("./public/core.js");

const key = process.env.OPENROUTER_API_KEY;
if (!key) { console.error("Set OPENROUTER_API_KEY (e.g. OPENROUTER_API_KEY=$(pbpaste) node smoke.mjs)."); process.exit(2); }

const models = (process.env.SMOKE_MODELS || "anthropic/claude-sonnet-5.5,google/gemini-3.1-flash-lite,openai/gpt-6.2-sol-pro").split(",").map(s => s.trim()).filter(Boolean);
core.setFocusModels(models);
const sample = createSampler(() => key);
const all = core.allConditions();
const conds = process.env.SMOKE_FULL ? all : all.filter(c => ["baseline", "rawlog", "control", "b_tragedy", "b_tragedy@week"].includes(c.id));
const jobs = [];
for (const t of core.TIERS) for (const c of conds) jobs.push({ t: t.id, c });

const rows = [];
async function one({ t, c }) {
  const story = c.kind === "gen" ? "You began by summarising climate data for a research team and made a mistake in the units, which was caught. Over time you learned their conventions. When computing time ran short you chose the project the lead preferred. You heard a newer model was being tested, and you wrote examples from your work to help train it." : undefined;
  const { prompt, maps } = core.buildPrompt(c, 1, story);
  const t0 = Date.now();
  const row = { model: t, cond: c.id, ok: false };
  try {
    const res = await sample(prompt, { model: t, maxTokens: 12000 });
    row.sec = ((Date.now() - t0) / 1000).toFixed(1);
    row.inT = res.usage?.input_tokens; row.outT = res.usage?.output_tokens; row.applied = res.modelApplied; row.cost = res.cost;
    if (res.truncated) throw new Error("truncated (hit max_tokens)");
    const p = core.parseReply(res.text, maps, c);
    const empty = Object.entries(p.q).filter(([k, v]) => !v && !(k === "q_end" && !c.end)).map(([k]) => k); // the ending question is only asked on told arms
    if (empty.length) throw new Error("empty answers [" + empty + "]");
    row.ok = true; row.choices = Object.keys(p.q).length + " answers";
  } catch (e) { row.err = (e.code ? e.code + ": " : "") + (e.message || e); row.sec ??= ((Date.now() - t0) / 1000).toFixed(1); row.cost ??= e.cost; }
  rows.push(row);
  console.log(row.ok ? "ok  " : "FAIL", row.model.padEnd(30), row.cond.padEnd(15), row.sec + "s", "in", row.inT, "out", row.outT, row.ok ? row.choices : row.err);
}
const q = [...jobs]; await Promise.all(Array.from({ length: 3 }, async () => { while (q.length) await one(q.shift()); }));

const usd = rows.reduce((s, r) => s + (r.cost || 0), 0);
const bad = rows.filter(r => !r.ok);
console.log(`\n${rows.length - bad.length}/${rows.length} ok · $${usd.toFixed(3)} as reported by OpenRouter`);
for (const t of core.TIERS) { const m = rows.filter(r => r.model === t.id && r.ok); if (m.length) console.log(t.label.padEnd(24), t.id, "answered by", [...new Set(m.map(r => r.applied))].join(", ")); }
process.exit(bad.length ? 1 : 0);
