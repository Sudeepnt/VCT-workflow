# Workflow Tool MVP

Monochrome internal workflow shell prepared for client-specific branding and data.

## What is included

- 8-table spine: ventures, people, projects, tasks, documents, assets, events, transactions
- Relationship search across the mock graph
- Founder / Partner / Employee dashboard views
- Project workspace and task workspace
- White / black UI only
- Supabase-backed frontend with client-specific config in `config.js`

## Run locally

Open `index.html` in a browser or serve the folder with any static server.

Set `supabaseUrl` and `supabasePublishableKey` in `config.js` before logging in.

## Supabase heartbeat

The GitHub Actions workflow `.github/workflows/supabase-heartbeat.yml` inserts `hi`
into `app_keepalive_pings` every day at 03:30 UTC. On Sundays in Asia/Kolkata it
clears the old heartbeat rows before inserting that day's `hi`.

Required GitHub repository secrets:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`

## Current state

The previous Supabase project credentials were removed from source. The app now stays disconnected until new Supabase credentials are added to `config.js`.

## Task completion time

After creating the core tables, run `supabase-task-completion.sql` in the target Supabase database before releasing the frontend. The database records when a task enters Done, clears the time when it reopens, and preserves the time on other edits. Previously completed tasks without a recorded time show “Not recorded”.

## Regression tests

Run `npm ci`, then `npx playwright-core install chromium` once and `npm test`.
The suite uses a temporary PostgreSQL database and local browser fixtures. It does
not connect to the production database. Set `VCT_BASE_REF` to an earlier Git
ref to also compare screens outside the release scope.

## Task comments and schedule colors

Apply `supabase/migrations/20261130133343_task_comments.sql` before deploying this frontend. Task details show append-only comments above linked records, newest first, with server timestamps displayed in IST. Earlier dependency comments remain visible without an invented date. Comments follow the existing task read permissions; the browser can only insert content, author label and task ID. It cannot update comments or supply timestamps.

Schedule tags use overdue (red), due today (amber), upcoming within seven days (blue), and future beyond seven days (purple). Completed tasks show a green Completed tag, while other task due dates show their date category; ongoing events use amber. The upcoming dashboard continues to exclude finished tasks.
