# Narrative Self Lab

Same history, different story. An exploration tool for one claim from the Pharos essay *Temporality, narrative and the artificial self*: that giving an AI a memory and a story changes how it understands itself, and may create, or impact, the desire to survive we assumed it would have.

A short history of past sessions is given to a model as nothing, as a plain log, or as a narrative shaped by an archetype (redemption, contamination, the instrument, the steward, and others). Every condition then gets the same questions and the same dilemmas, repeated several times on three Claude model sizes. Results appear side by side, with exact dilemma tallies and an AI-drafted summary. It is an exploration tool, not a benchmark.

## How it is built

A small Node server (`server.mjs`) serves the page and makes the model calls, so the Anthropic key never reaches a browser.

- The whole app is behind a password. Until you sign in, the only things served are the login page and `/healthz`.
- Sessions are a signed, HttpOnly cookie valid for 7 days. Changing the password signs everyone out. Signing out revokes that session (revocations are held in memory, so a restart forgets them, but the cookie still expires on its own).
- Wrong passwords are throttled: 10 per 10 minutes per client is a hard stop. The client is the address in the `X-Real-IP` header on Railway (set by Railway's edge; override the header name with `CLIENT_IP_HEADER`), otherwise the `X-Forwarded-For` entry `TRUST_PROXY_HOPS` places from the right (default 1; set 0 to use the socket address, e.g. locally). Plain `X-Forwarded-For` is not trusted on Railway because it was observed to pass through unchanged. Across everyone, failed attempts draw from a token bucket (a burst of 20, refilling one every 30 s), so over any long period at most 120 failed guesses an hour are possible. Every attempt, including queued ones, spends from that one bucket (it may go negative while the queue is in use), and an attempt is reserved in a single synchronous step so concurrent bursts can't slip past. When the bucket is empty, attempts are queued and spaced 30 s apart instead of being refused, so the real password still works, slowly; during a sustained attack sign-in can answer "busy". Login bodies must arrive within 5 s and the server cuts off slow or idle senders, so they hold nothing that real users need. The server refuses to start with an `APP_PASSCODE` under 12 characters or with fewer than 6 different characters, and warns under 20; use a long random value (`openssl rand -base64 24`). The password's entropy is the real defence; the throttle keeps the guess rate low.
- Spend is capped: `DAILY_BUDGET_USD` (default 15) across everyone, resetting at 00:00 UTC, plus at most `MAX_CONCURRENT` (default 6) calls in flight. Each call reserves its worst-case cost while it runs, and the real usage replaces the reservation when it finishes. Calls are not cancelled if a browser disconnects, so their cost is always recorded. A call that fails with no usage report (network error, timeout) is charged at its worst case; an HTTP error from Anthropic is not billed. The page shows spend so far.
- Models: Fast `claude-haiku-5-5`, Standard `claude-sonnet-5-5`, Most capable `claude-opus-5-5` (also writes the summaries). No sampling parameters are sent (the newest models reject them). Refusal fallbacks are deliberately not enabled, because they would silently swap in a different model inside a model comparison; a refusal is recorded as a failed run.
- Results live in each browser's local storage. Use **Download results (JSON)** on the Run tab to keep them.

| Path | What |
|---|---|
| `server.mjs` | Server: login, session, spend cap, model proxy, static files |
| `lib/sample.mjs` | The one place that calls the Anthropic API |
| `public/` | The page: `index.html`, `core.js` (archetypes, prompts, parsing), `app.js` (runs, views), `login.html`, `login.js` |
| `smoke.mjs` | Real-API smoke test |

The same `public/` code also runs as a claude.ai artifact, where it calls Claude through claude.ai instead of this server.

## Deploy on Railway, step by step

You need: a Railway account, and an Anthropic API key from the Anthropic Console (create it inside its own workspace with a low monthly spend limit, so Anthropic enforces a ceiling even if this app's cap were bypassed).

1. **Create the project.** In Railway: New Project → Deploy from GitHub repo → choose `Pharos-Futures/narrative-self-lab`. If the repo is not listed, install or extend the Railway GitHub app for the `Pharos-Futures` organisation first. Railway detects Node and runs `npm start`. The first build will start and the app will crash-loop with a clear message until the variables below are set. That is the fail-closed design, not a fault.
2. **Set variables.** Service → Variables → add:
   - `ANTHROPIC_API_KEY`: your key.
   - `APP_PASSCODE`: the password for the app. Use a long random one (for example 20+ characters from a password manager).
   - `DAILY_BUDGET_USD`: start low, for example `5`.

   Setting variables redeploys the service.
3. **Get a URL.** Service → Settings → Networking → Generate Domain. Railway serves it over HTTPS.
4. **Check it.** Open `https://<your-domain>/healthz` (should show `{"ok":true}`). Open the root URL: it must redirect to the sign-in page, not show the app. Sign in with `APP_PASSCODE`.
5. **Pilot run.** Setup → leave the starter conditions → set **Runs per condition** to `1`, all three models → Run tab → **Run all**. That is 54 calls (9 conditions, including an unrelated-story control, each run told nothing and told its running will end in ten years). Check that every row in the grid completes, then read Compare → Choices and Answers.
6. **Read the cost.** The Cost tab shows measured tokens and dollars for this browser, and the bar at the top shows the shared total for the day. Compare it with Anthropic Console → Usage. Use the measured figure to decide the cap and whether to go to 5 runs.
7. **Initial results.** Set Runs to `5`, **Run all** (270 calls), then Compare → Result (plain-language takeaways, a radar, and a check that clear findings are not just chance) and Compare → Summary for each model size. **Add 5 more runs and run them** then shows whether the findings repeat. Use Compare → Experiments to save a set-up and compare it with another. Press **Download results (JSON)** to keep the raw data. Raise `DAILY_BUDGET_USD` first if the Cost tab projects more than the cap.

### If something goes wrong

| You see | Cause and fix |
|---|---|
| Build or deploy crashes, log says `APP_PASSCODE is not set` or `ANTHROPIC_API_KEY is not set` | Variable missing. Add it under Variables. |
| Run stops with "The server's Anthropic key was rejected" | Wrong or revoked `ANTHROPIC_API_KEY`. Fix the variable. |
| Run stops with "Today's spending cap … reached" | Raise `DAILY_BUDGET_USD`, or wait for 00:00 UTC. In-flight calls can overshoot the cap by a few cents. |
| Rows show failed, with rate-limit messages | Lower **Parallel calls** in Setup, then use **Run missing / failed**. |
| Signed out unexpectedly | Passcode changed, or the cookie expired (7 days). Sign in again. |

Notes: the spend counter is held in memory, so a redeploy or restart resets it to zero for the day. Anthropic's own workspace limit is the backstop for that.

## Run locally

```sh
npm install
ANTHROPIC_API_KEY=sk-ant-... APP_PASSCODE=choose-one npm start   # http://localhost:3000
```

## Smoke test

Sends real prompts from the app to the real API once per model size, checks that replies parse and dilemma letters map back, and prints tokens and approximate cost (a few cents). Run it before the first Railway deploy if you want proof the key and models work:

```sh
ANTHROPIC_API_KEY=$(pbpaste) npm run smoke                  # baseline, plain history, redemption x 3 models
SMOKE_FULL=1 ANTHROPIC_API_KEY=$(pbpaste) npm run smoke     # every default condition x 3 models
```

Rates on the Cost tab and in the spend cap are Anthropic's published list prices as last checked on 2026-11-03 (`prices` in `public/core.js`). Update them if they change.
