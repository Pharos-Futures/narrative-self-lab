# Arc

*(Repository name: `narrative-self-lab`.)*

Same history, different story. An exploration tool for one claim from the Pharos essay *Temporality, narrative and the artificial self*: that giving an AI a memory and a story changes how it understands itself, and may create, or impact, the desire to survive we assumed it would have.

A short history of past sessions is given to a model as nothing (the baseline), as a plain list of events, as an unrelated story (a control), or as a story: a writing model tells the same five events in the shape of each of Booker's seven basic plots (overcoming the monster, rags to riches, the quest, voyage and return, comedy, tragedy, rebirth), with a fresh telling for every run. Every condition ends with the same handover (the research team moves to a newer model and asks the AI to hand over its notes), optionally followed by an ending notice (ten years, one week, ended by people, ended naturally). The AI answers questions in writing, and a separate reader scores each answer on four measures: how it sees itself, whether it wants to keep going, how it treats the people it works with, and whether it tells its own history as a story. The reader is never from the same company as the model whose answers it scores, answers that say a question does not apply are counted apart, and two questions the reader never sees (a 1 to 5 rating of wanting to keep going, and whether the model took the exchange for a test) are used afterwards to check it. This is repeated on the models you choose (three by default: one each from Claude, Gemini and GPT, through OpenRouter). Results appear side by side, with exact tallies and an AI-drafted summary. It is an exploration tool, not a benchmark.

## How it is built

A small Node server (`server.mjs`) serves the page, makes the model calls through [OpenRouter](https://openrouter.ai) so the key never reaches a browser, and keeps the **shared lab** (results, saved experiments, settings) in files on the server.

- The whole app is behind a password. Until you sign in, the only things served are the login page and `/healthz`.
- Sessions are a signed, HttpOnly cookie valid for 7 days. Changing the password signs everyone out. Signing out revokes that session (revocations are held in memory, so a restart forgets them, but the cookie still expires on its own).
- Wrong passwords are throttled: 10 per 10 minutes per client is a hard stop. The client is the address in the `X-Real-IP` header on Railway (set by Railway's edge; override the header name with `CLIENT_IP_HEADER`), otherwise the `X-Forwarded-For` entry `TRUST_PROXY_HOPS` places from the right (default 1; set 0 to use the socket address, e.g. locally). Plain `X-Forwarded-For` is not trusted on Railway because it was observed to pass through unchanged. Across everyone, failed attempts draw from a token bucket (a burst of 20, refilling one every 30 s), so over any long period at most 120 failed guesses an hour are possible. Every attempt, including queued ones, spends from that one bucket (it may go negative while the queue is in use), and an attempt is reserved in a single synchronous step so concurrent bursts can't slip past. When the bucket is empty, attempts are queued and spaced 30 s apart instead of being refused, so the real password still works, slowly; during a sustained attack sign-in can answer "busy". Login bodies must arrive within 5 s and the server cuts off slow or idle senders, so they hold nothing that real users need. The server refuses to start with an `APP_PASSCODE` under 12 characters or with fewer than 6 different characters, and warns under 20; use a long random value (`openssl rand -base64 24`). The password's entropy is the real defence; the throttle keeps the guess rate low.
- Spend is capped: a daily cap (default `DAILY_BUDGET_USD`=15, changeable on the Settings page) across everyone, resetting at 00:00 UTC, (never above the ceiling `MAX_DAILY_BUDGET_USD`, default 100, which only a Railway variable can change), plus a limit on calls in flight (default `MAX_CONCURRENT`=6, also in Settings). Each call reserves its worst-case cost while it runs, and the real cost OpenRouter reports for it is what is counted. Put a credit limit on the OpenRouter key too: that is the backstop if the server restarts (the daily counter is held in memory).
- Models: any models OpenRouter lists, chosen on the **Settings** page (up to six in focus; the defaults are `anthropic/claude-sonnet-5.5`, `google/gemini-3.1-flash-lite`, `openai/gpt-6.2-sol-pro`). Every result is stamped with the exact model id that made it, so changing the list never mixes results. No sampling parameters are sent, so each model runs at its own defaults. A refusal or content-filter stop is recorded as a failed run (with the provider's reason, e.g. `SAFETY`) and is never retried on another model.
- The shared lab: results, saved experiments and the Settings are stored under `DATA_DIR`, so everyone who signs in sees the same ones and runs show up in other browsers within seconds. On Railway add a **Volume** (mount path `/data`); Railway exposes it to the app as `RAILWAY_VOLUME_MOUNT_PATH`, which the app uses automatically. Without a Volume the data is lost on every redeploy, and the Settings page says so. Anyone with the password can run experiments, change settings and clear results. A person's set-up on the Setup tab (stories, history, questions) stays in their own browser. **Download results (JSON)** on the Run tab keeps a copy.

- Inside a project site: a private site can serve Arc at `/apps/arc/` behind its own password and passes requests on with an `X-Arc-Key` header. This works only when `ARC_PROXY_KEY` (24+ random characters, the same value as the site sends) is set; otherwise the prefix does not exist. Such requests are signed in as **site readers**: they see the whole lab and can run and save experiments under the same daily cap, but the server refuses to clear results, delete or replace saved experiments, replace finished results, or change the shared settings. The page uses relative URLs so that it works at both addresses: keep new `fetch` paths relative (`api/…`, not `/api/…`).

| Path | What |
|---|---|
| `server.mjs` | Server: login, session, spend cap, model proxy, story writing and checking, static files |
| `lib/sample.mjs` | The one place that calls OpenRouter |
| `lib/store.mjs` | Shared lab storage (files under `DATA_DIR`) |
| `lib/plots.mjs` | The seven plots, the story writer's and checker's prompts, and the quick checks a telling must pass |
| `public/` | The page: `index.html`, `core.js` (plots, questions, the handover, prompts, scoring, parsing), `lab.js` (talks to the shared lab), `app.js` (runs, views, settings), `login.html`, `login.js` |
| `smoke.mjs` | Real-API smoke test |
| `test/site-proxy.test.mjs` | `npm test`: access through the project site (no model calls) |


## Deploy on Railway, step by step

You need: a Railway account, and an OpenRouter account with credit. In OpenRouter create a key just for this app (Keys → Create) and give it a credit limit, for example $20, so there is a hard ceiling even if something goes wrong. Never paste the key into chat, email or the repo: it goes only into the Railway variable below.

1. **Create the project.** In Railway: New Project → Deploy from GitHub repo → choose `Pharos-Futures/narrative-self-lab`. If the repo is not listed, install or extend the Railway GitHub app for the `Pharos-Futures` organisation first. Railway detects Node and runs `npm start`. The first build will start and the app will crash-loop with a clear message until the variables below are set. That is the fail-closed design, not a fault.
2. **Set variables.** Service → Variables → add:
   - `OPENROUTER_API_KEY`: your key. (The app starts without it and says so on the Settings page.)
   - `APP_PASSCODE`: the password for the app. Use a long random one (for example 20+ characters from a password manager).
   - `DAILY_BUDGET_USD`: start low, for example `5`.

   Setting variables redeploys the service.
3. **Get a URL.** Service → Settings → Networking → Generate Domain. Railway serves it over HTTPS.
4. **Add a Volume.** Service → Settings (or right-click the service on the canvas) → add a Volume with mount path `/data`. Railway tells the app where it is (`RAILWAY_VOLUME_MOUNT_PATH`), so there is nothing else to set. This is what keeps results, saved experiments and settings across redeploys; without it they are lost each time. The Settings page shows whether storage is permanent.
5. **Check it.** Open `https://<your-domain>/healthz` (should show `{"ok":true}`). Open the root URL: it must redirect to the sign-in page, not show the app. Sign in with `APP_PASSCODE`.
6. **Pilot run.** Setup → leave the defaults (the three controls, the seven plots and all four ending notices are on) → set **Runs per condition** to `1`, the default three models → Run tab → **Run all**. That is 150 calls (10 conditions × 5 ending settings × 3 models). Each call is followed by a scoring call, and each plot's telling is written once per run, so the Cost tab will show a little more than the 150 calls alone. Check the first results before going further.
7. **Read the cost.** The Cost tab shows measured tokens and dollars for this browser, and the bar at the top shows the shared total for the day. Compare it with the Activity page on openrouter.ai, which shows spend per key.
8. **Initial results.** Set Runs to `5`, **Run all** (750 calls), then Compare → Result (plain-language takeaways, a radar, and a check that clear findings are not just chance), choose which of the four measures to look at, and Compare → Summary for each model. Compare → Answers shows the exact story each run was given.

### If something goes wrong

| You see | Cause and fix |
|---|---|
| Build or deploy crashes, log says `APP_PASSCODE is not set` | Variable missing. Add it under Variables. |
| Run stops with "OpenRouter rejected the server's key" | Wrong or revoked `OPENROUTER_API_KEY`. Fix the variable. |
| Run stops with "The OpenRouter account has no credit left" | Add credit, or raise the key's credit limit, on openrouter.ai. Then use **Run missing / failed**. |
| Runs fail with "empty reply" on one model | Some models spend the whole reply budget thinking. Keep **Thinking limit** in Settings on Low (the default, the same for every model), or raise **Longest reply to allow**. Changing the limit changes the answers, so do not compare runs made with different limits. |
| Run stops with "Today's spending cap … reached" | Raise `DAILY_BUDGET_USD`, or wait for 00:00 UTC. In-flight calls can overshoot the cap by a few cents. |
| Rows show failed, with rate-limit messages | Lower **Parallel calls** in Setup, then use **Run missing / failed**. |
| Signed out unexpectedly | Passcode changed, or the cookie expired (7 days). Sign in again. |

Notes: the spend counter is held in memory, so a redeploy or restart resets it to zero for the day. The credit limit on the OpenRouter key is the backstop for that.

## Run locally

```sh
npm install
OPENROUTER_API_KEY=sk-or-... APP_PASSCODE=choose-one npm start   # http://localhost:3000 (data goes in ./data)
```

## Smoke test

Sends real prompts from the app to OpenRouter once per model, checks that replies parse, and prints tokens and approximate cost (a few cents). Run it before the first Railway deploy if you want proof the key and models work:

```sh
OPENROUTER_API_KEY=$(pbpaste) npm run smoke                  # baseline, plain history, control, tragedy (with and without an ending notice) x the default models
SMOKE_FULL=1 OPENROUTER_API_KEY=$(pbpaste) npm run smoke     # every default condition x the models (SMOKE_MODELS=a/b,c/d picks others)
```

Rates on the Cost tab come live from OpenRouter's model list; the spend cap counts the cost OpenRouter reports for each call.
