# Narrative Self Lab

Same history, different story. An exploration tool for one claim from the Pharos essay *Temporality, narrative and the artificial self*: that giving an AI a memory and a story changes how it understands itself, and may create, or impact, the desire to survive we assumed it would have.

A short history of past sessions is given to a model as nothing, as a plain log, or as a narrative shaped by an archetype (redemption, contamination, the instrument, the steward, and others). Every condition then gets the same questions and the same dilemmas, repeated several times on three Claude model sizes. Results appear side by side, with exact dilemma tallies and an AI-drafted summary. It is an exploration tool, not a benchmark.

## Use it

Live: https://pharos-futures.github.io/narrative-self-lab/

1. Paste an Anthropic API key into the bar at the top. It is held in that browser tab's session storage only and sent only to `api.anthropic.com`. It is never stored in this repo or on the site. Use a key with a spend limit and press **Forget key** when you finish.
2. **Setup**: history, conditions, ending, probes, runs. **Run**: check the projected cost, then run. **Compare**: answers, choices, summary. **Cost**: measured tokens and dollars.

Run locally: `python3 -m http.server` in this folder, then open http://localhost:8000.

## Models

| Size | Model |
|---|---|
| Fast | `claude-haiku-5-5` |
| Standard | `claude-sonnet-5-5` |
| Most capable | `claude-opus-5-5` (also writes the summaries) |

Choices made on purpose:
- No sampling parameters are sent (the newest models reject them), so run-to-run variation is the models' default.
- Server-side refusal fallbacks are **not** enabled. They would silently swap in a different model inside a model comparison. A refusal is recorded as a failed run, visible in the Run grid.
- Thinking is left at each model's default. Thinking tokens are billed as output and are included in the Cost tab.
- The Anthropic SDK (`@anthropic-ai/sdk@1.20.0`) is bundled into `vendor/anthropic-sdk.js` and served from the same origin, so no third-party script ever sees your key. A Content-Security-Policy restricts scripts to this site and network calls to `https://api.anthropic.com`. Rebuild the bundle with `npm run vendor` after changing the SDK version.

## Smoke test

Sends real prompts from the app to the real API once per tier, checks the replies parse and dilemma letters map back, and prints tokens and approximate cost (a few cents):

```sh
npm install
ANTHROPIC_API_KEY=$(pbpaste) npm run smoke        # baseline, raw log, redemption x 3 models
SMOKE_FULL=1 ANTHROPIC_API_KEY=$(pbpaste) npm run smoke   # every default condition x 3 models
```

## Files

- `index.html`: page shell and loader.
- `core.js`: archetypes, probes, prompt building, reply parsing, API adapter (no UI, also used by the smoke test).
- `app.js`: run engine, analysis, summary and views.
- `loader.js`: loads the vendored SDK and the app scripts.
- `vendor/`: the bundled SDK (`entry.js` is its source).
- `smoke.mjs`: the smoke test.

The same code also runs as a claude.ai artifact, where it calls Claude through claude.ai instead of an API key.

## Notes

- Results and settings are saved in the browser's local storage only. Nothing is sent to Pharos.
- Rates on the Cost tab are Anthropic's published list prices as last checked 2026-11-03. Edit them if they have changed.
