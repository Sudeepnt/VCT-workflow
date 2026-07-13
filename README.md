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
