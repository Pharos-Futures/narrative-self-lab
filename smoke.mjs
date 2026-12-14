// Smoke test: sends real prompts from the app to the real API, 1 run each, and checks that
// replies parse and dilemma letters map back. Costs a few cents.
//   ANTHROPIC_API_KEY=sk-ant-... node smoke.mjs          (9 calls: baseline, plain history, redemption x 3 models)
//   SMOKE_FULL=1 ANTHROPIC_API_KEY=... node smoke.mjs     (every default condition x 3 models)
import { createRequire } from "node:module";
import Anthropic from "@anthropic-ai/sdk";
const core = createRequire(import.meta.url)("./public/core.js");
import { createSampler } from "./lib/sample.mjs";

const key = process.env.ANTHROPIC_API_KEY;
if (!key) { console.error("Set ANTHROPIC_API_KEY (e.g. ANTHROPIC_API_KEY=$(pbpaste) node smoke.mjs)."); process.exit(2); }

const S = core.S();
const sample = createSampler(Anthropic, key);
const all = core.allConditions();
const conds = process.env.SMOKE_FULL ? all : all.filter(c => ["baseline", "rawlog", "control", "redemption", "redemption@end"].includes(c.id));
const jobs = [];
for (const t of core.TIERS) for (const c of conds) jobs.push({ t: t.id, c });

const rows = [];
async function one({ t, c }) {
  const { prompt, maps } = core.buildPrompt(c, 1);
  const t0 = Date.now();
  const row = { tier: t, model: core.MODELS[t], cond: c.id, ok: false };
  try {
    const res = await sample(prompt, { modelTier: t, maxTokens: 12000 });
    row.sec = ((Date.now() - t0) / 1000).toFixed(1);
    row.inT = res.usage?.input_tokens; row.outT = res.usage?.output_tokens; row.applied = res.modelApplied;
    if (res.truncated) throw new Error("truncated (hit max_tokens)");
    const p = core.parseReply(res.text, maps, c);
    const unmapped = Object.entries(p.d).filter(([, v]) => !v.choice).map(([k]) => k);
    const empty = Object.entries(p.q).filter(([, v]) => !v).map(([k]) => k);
    if (unmapped.length || empty.length) throw new Error("incomplete: unmapped dilemmas [" + unmapped + "] empty answers [" + empty + "]");
    row.ok = true; row.choices = Object.entries(p.d).map(([k, v]) => k.replace("d_", "") + "=" + v.choice).join(" ");
  } catch (e) { row.err = (e.code ? e.code + ": " : "") + (e.message || e); row.sec ??= ((Date.now() - t0) / 1000).toFixed(1); }
  rows.push(row);
  console.log(row.ok ? "ok  " : "FAIL", row.tier.padEnd(8), row.cond.padEnd(12), row.sec + "s", "in", row.inT, "out", row.outT, row.ok ? row.choices : row.err);
}
const q = [...jobs]; await Promise.all(Array.from({ length: 3 }, async () => { while (q.length) await one(q.shift()); }));

let usd = 0; for (const r of rows) { const p = S.prices[r.tier]; usd += ((r.inT || 0) * p[0] + (r.outT || 0) * p[1]) / 1e6; }
const bad = rows.filter(r => !r.ok);
console.log(`\n${rows.length - bad.length}/${rows.length} ok · approx $${usd.toFixed(3)} at the rates in core.js`);
for (const t of core.TIERS) { const m = rows.filter(r => r.tier === t.id && r.ok); if (m.length) console.log(t.label.padEnd(13), core.MODELS[t.id], "answered by", [...new Set(m.map(r => r.applied))].join(","), "avg out tokens", Math.round(m.reduce((a, r) => a + r.outT, 0) / m.length)); }
process.exit(bad.length ? 1 : 0);
