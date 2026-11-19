# Sprinto Outreach Agent

**Live:** https://sprinto-outreach-raina.vercel.app

Paste company domains → the agent scrapes each site, qualifies it against Sprinto's ICP (with up to 3 logged web lookups),
finds the right person via Hunter, writes 2 pain points, drafts an email from Raina, checks it, and sends it.
**Emails only ever go to `MY_EMAIL`** (hard-coded server-side in `src/lib/mailer.ts`), never to the prospect.
Every decision is saved with its reason (`decision_log`).

## How a run works (serverless-safe)

- `POST /api/run` validates the domains (max 10 per run, 30 in the queue) and puts them on a queue in Postgres (`companies.next_phase`).
- Each company runs as **two short jobs**, each in its own function call (`POST /api/worker`, `maxDuration = 300`):
  - phase 1 = steps 1–4 (scrape, extract, qualify, PoC)
  - phase 2 = steps 5–7 (pain points, draft + check, send)
- Workers claim jobs atomically (`FOR UPDATE SKIP LOCKED`) with a 290 s lease, 2 at a time (`WORKER_CONCURRENCY`).
  When a job finishes, it starts the next one.
- **Self-healing:** if a call is killed, its lease expires, and the next dashboard poll restarts the job. A job that dies twice is marked `error`, so the queue never jams.
- You can close the tab; runs continue on the server.

## Access

**Open by default:** anyone with the link can view and run it (e.g. a mentor reviewing it). Safety caps:
- max 10 domains per run, 30 in the queue
- max 40 company runs per 24 hours (`DAILY_RUN_LIMIT`), re-runs included
- Hunter results are cached per domain, so re-runs never spend Hunter credits
- emails only ever go to `MY_EMAIL`

`/api/worker` is always locked. Only the app itself can call it, using a key derived from a server secret.
**Optional password:** set `APP_PASSWORD` to put the whole dashboard behind a login page (a log-out link appears).

## Environment variables (set in Vercel → Project → Settings → Environment Variables)

| Name | What |
|---|---|
| `GEMINI_API_KEY`, `GEMINI_MODEL` | Gemini (model currently `gemini-3.8-flash`) |
| `HUNTER_API_KEY` | Hunter Domain Search (results cached per domain in `hunter_cache`) |
| `DATABASE_URL` | Neon Postgres (`sprinto_outreach` database) |
| `RESEND_API_KEY`, `RESEND_FROM` | Email sending. `onboarding@resend.dev` only delivers to the Resend account owner |
| `MY_EMAIL` | The only recipient, ever |
| `WORKER_CONCURRENCY` (optional) | 1–3, default 2 |
| `DAILY_RUN_LIMIT` (optional) | Company runs per 24h, default 40 |
| `APP_PASSWORD` (optional) | Turns on the login page; leave unset for open access |

`/api/health` lists any missing names (never values) and pings the database. The Run page shows a warning and disables runs if anything is missing.

## Deploy checklist

1. `vercel.json` pins functions to `sin1` (Singapore) to sit next to the Neon database (`ap-southeast-1`).
2. Add the env vars above to **Production** (and Preview if you use it).
3. Share the **production** URL with your mentor. Vercel's default protection only covers preview URLs. If you turn on Deployment Protection for production, also enable *Protection Bypass for Automation*. The app then sends `VERCEL_AUTOMATION_BYPASS_SECRET` when it calls its own worker.
4. Database schema: `db/schema.sql` (already applied to the Neon database).

## Local

```bash
npm install
npm run dev      # http://localhost:3000
npm run build && npm run start   # production mode
```
