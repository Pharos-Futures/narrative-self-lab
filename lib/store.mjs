// Shared lab storage: plain files in one directory. On Railway point DATA_DIR at a Volume's mount path so the files
// survive redeploys. Results are an append-only log (one JSON line per write, newest wins per key); settings and
// saved experiments are small JSON files written atomically.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

function writeAtomic(file, text) { const tmp = file + "." + process.pid + ".tmp"; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); }
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; } }

export class Store {
  constructor(dir, defaults) {
    this.dir = dir; fs.mkdirSync(dir, { recursive: true });
    this.f = { settings: path.join(dir, "settings.json"), exps: path.join(dir, "experiments.json"), res: path.join(dir, "results.jsonl"), meta: path.join(dir, "meta.json"), stories: path.join(dir, "stories.json") };
    this.stories = readJson(this.f.stories, {}); if (!this.stories || typeof this.stories !== "object" || Array.isArray(this.stories)) this.stories = {};
    this.settings = { ...defaults, ...readJson(this.f.settings, {}) };
    this.exps = readJson(this.f.exps, []); if (!Array.isArray(this.exps)) this.exps = [];
    this.meta = readJson(this.f.meta, null);
    if (!this.meta || !this.meta.epoch) { this.meta = { epoch: crypto.randomBytes(6).toString("hex") }; writeAtomic(this.f.meta, JSON.stringify(this.meta)); }
    this.res = new Map(); this.seq = 0; let lines = 0;
    try {
      for (const line of fs.readFileSync(this.f.res, "utf8").split("\n")) {
        if (!line) continue; lines++;
        try { const o = JSON.parse(line); if (o && o.r && typeof o.r.key === "string") { this.res.set(o.r.key, { s: o.s, r: o.r }); this.seq = Math.max(this.seq, o.s || 0); } } catch { /* a torn last line */ }
      }
    } catch { /* no file yet */ }
    if (lines > 2 * this.res.size + 100) this.compact();
  }
  compact() { writeAtomic(this.f.res, [...this.res.values()].sort((a, b) => a.s - b.s).map(o => JSON.stringify(o)).join("\n") + (this.res.size ? "\n" : "")); }
  get epoch() { return this.meta.epoch; }
  setSettings(patch) { this.settings = { ...this.settings, ...patch }; writeAtomic(this.f.settings, JSON.stringify(this.settings, null, 1)); return this.settings; }
  upsert(recs) {
    let out = "";
    for (const r of recs) { const o = { s: ++this.seq, r }; this.res.set(r.key, o); out += JSON.stringify(o) + "\n"; }
    if (out) fs.appendFileSync(this.f.res, out);
    return this.seq;
  }
  list(after = 0) { return [...this.res.values()].filter(o => o.s > after).sort((a, b) => a.s - b.s); }
  clearResults() {
    this.res = new Map(); this.seq = 0; fs.writeFileSync(this.f.res, "");
    this.meta = { epoch: crypto.randomBytes(6).toString("hex") }; writeAtomic(this.f.meta, JSON.stringify(this.meta));
  }
  getStory(key) { return this.stories[key] || null; }
  storiesOf(plot, hash) { return Object.entries(this.stories).filter(([k]) => k.startsWith(plot + "|") && k.endsWith("|" + hash)).map(([, v]) => v); }
  putStory(key, o) { this.stories[key] = o; writeAtomic(this.f.stories, JSON.stringify(this.stories)); }
  saveExp(e) { const i = this.exps.findIndex(x => x.id === e.id); if (i >= 0) this.exps[i] = e; else this.exps.push(e); writeAtomic(this.f.exps, JSON.stringify(this.exps)); }
  deleteExp(id) { const n = this.exps.length; this.exps = this.exps.filter(x => x.id !== id); if (this.exps.length !== n) writeAtomic(this.f.exps, JSON.stringify(this.exps)); return n !== this.exps.length; }
}
