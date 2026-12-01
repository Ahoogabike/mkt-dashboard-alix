# Ahooga dashboard

One Cloudflare Worker that hosts Ahooga's internal marketing tools behind a Microsoft 365 sign-in:

| Tool | Page | Data (D1 collections) | Filled by |
|---|---|---|---|
| Site Fixer | `/m/site-fixer/` | `issues`, `rules`, `runs`, `config` | Site Fixer scheduled task (on Alix's computer) |
| Mention radar | `/m/mention-radar/` | `mentions`, `radar` | Daily mention sweep scheduled task |
| Journey News Tracker | `/m/journey-tracker/` | `items` | Biweekly Customer Journey News task |

## How it fits together

```
Browser ──Cloudflare Access (M365)──▶ Worker ─┬─ public/            shell + one folder per tool
                                              ├─ /api/m/<tool>/…     document API on D1
                                              ├─ /api/sample         Claude (Anthropic API)
Claude scheduled tasks ──connector──▶ /mcp/<MCP_TOKEN>  (same D1 data)
```

- **Shell** (`public/index.html`): sidebar and overview, built from `public/modules.json`. Each tool opens in a frame, so its styling never clashes with the others.
- **Tools** live in `public/m/<id>/index.html`. They were Claude artifacts and still call `window.claude.use('db' | 'user' | 'sample' | 'downloads')`. `public/shared/claude-shim.js` answers those calls with this Worker's API, so an artifact ports with one added script tag.
- **Data**: one D1 table of JSON documents, namespaced per tool (`module`, `collection/id`). Pages poll a per-tool change clock every 8 seconds, so edits by colleagues or by a scheduled task appear without reloading.
- **Who can edit**: everyone who passes Access can view. `EDITOR_EMAILS` decides who can change data (default: anyone `@ahooga.bike`).
- **Claude in the pages** ("Revise fix with Claude"): the Worker calls the Anthropic API with `ANTHROPIC_API_KEY`. The key never reaches the browser.
- **Not carried over**: the Site Fixer "Scan now" and "Apply approved fixes" buttons. A page outside Claude can't start a Claude scheduled task. Approved fixes are applied on the task's next run, or start the task from Claude.

## First deploy

You need: Cloudflare account access, Node 20+, this repo on GitHub.

1. **Install and create the database**
   ```sh
   npm install
   npx wrangler login
   npx wrangler d1 create ahooga-dashboard
   ```
   Paste the printed `database_id` into `wrangler.toml`.

2. **Secrets**
   ```sh
   npx wrangler secret put ANTHROPIC_API_KEY   # from console.anthropic.com
   npx wrangler secret put MCP_TOKEN           # generate: openssl rand -hex 32
   ```

3. **Deploy once** (also creates the tables): `npm run deploy`. Note the URL, e.g. `https://ahooga-dashboard.<account>.workers.dev`. Every request now returns 401 until Access is set up. That's expected.

4. **Optional custom domain**: if `ahooga.bike` DNS is on Cloudflare, Workers & Pages → ahooga-dashboard → Settings → Domains & Routes → add `dashboard.ahooga.bike`.

5. **Cloudflare Access** (Zero Trust dashboard)
   - Settings → Authentication → add **Microsoft Entra ID** as a login method (or One-time PIN to start).
   - Access → Applications → Add → **Self-hosted**. Domain: your dashboard host. Policy: *Allow*, Include → Emails ending in `@ahooga.bike`.
   - Add a **second** self-hosted application for the same host with path `mcp`, policy action **Bypass**, Include → Everyone. The connector authenticates with its own secret, and Claude can't sign in through Access.
   - On the first application, copy the **Application Audience (AUD) tag**.
   - Workers.dev host only: in the Worker's Settings → Domains & Routes, turn on Cloudflare Access for the workers.dev route, then use the AUD that creates.

6. **Point the Worker at Access**: in `wrangler.toml` set `ACCESS_TEAM_DOMAIN` (e.g. `ahooga.cloudflareaccess.com`) and `ACCESS_AUD`, then `npm run deploy` again. Open the dashboard. You should land on the Microsoft sign-in.

7. **Deploy on every push (GitHub)**: Workers & Pages → ahooga-dashboard → Settings → Build → Connect to Git → pick this repo. Build command: *(empty)*. Deploy command: `npm run deploy`. Pushes to `main` now go live, and other branches get preview URLs.

## Connect Claude (scheduled tasks and data migration)

claude.ai → Settings → Connectors → **Add custom connector**
- Name: `Ahooga Dashboard`
- URL: `https://<dashboard host>/mcp/<MCP_TOKEN>`

Tools it offers: `list_modules`, `list_docs`, `get_doc`, `set_doc`, `update_doc`, `bulk_set`, `delete_doc`. Treat the URL like a password: anyone with it can read and write dashboard data. To rotate it, set a new `MCP_TOKEN` and update the connector.

**Move the existing data** (one time, once the connector is added). In a Claude chat with both the artifacts tools and this connector, ask:
> Copy every document from the Site Fixer artifact (collections issues, rules, runs, config), the Mention radar artifact (mentions, radar) and the Journey News Tracker artifact (items) into the Ahooga Dashboard connector, modules site-fixer, mention-radar and journey-tracker, same paths. Use bulk_set in batches of 100, then compare counts.

**Switch the scheduled tasks**: in each task's prompt, replace "write to the artifact's database" with "write through the Ahooga Dashboard connector, module `<id>`", keeping the same collections and fields. Run each once and check the page.

## Add a tool

From a saved HTML page, such as a Claude artifact's code:
```sh
npm run add-module -- ~/Downloads/dealer-map.html dealer-map "Dealer map" --icon chart --description "Dealers by tier on a map"
npm run dev        # check it at http://localhost:8787/#/dealer-map
git add . && git commit -m "Add dealer map" && git push
```
The script copies the page to `public/m/dealer-map/`, adds the shim, and registers it in `modules.json`. It warns if the page uses Claude features the dashboard doesn't provide (for example connectors called from the page), and those parts will show as unavailable.

A page with no data needs nothing else. A page that keeps data gets its own namespace automatically. For a brand-new tool, `db.collection('x')` and `db.doc('x/id')` work the same way.

Icons: `wrench`, `radar`, `route`, `chart`, `list`, `grid`.

## Local development

```sh
cp .dev.vars.example .dev.vars        # sets a local MCP_TOKEN
npm run db:migrate:local
npm run dev                            # http://localhost:8787, signed in as DEV_USER_EMAIL
npm test                               # API + MCP smoke test (with dev running)
```
Locally, with `ACCESS_TEAM_DOMAIN` empty, requests from localhost are signed in as `DEV_USER_EMAIL`. On the deployed Worker that fallback never applies.

## API (for new tools)

All routes need an Access session. Writes need an editor.

| Method | Route | Body / query |
|---|---|---|
| GET | `/api/me` | → `{email, name, canWrite}` |
| GET | `/api/m/<tool>/docs` | `?collection=items&limit=&offset=` |
| GET | `/api/m/<tool>/doc` | `?path=items/abc` |
| PUT | `/api/m/<tool>/doc` | `{path, data, merge?}` create or replace |
| PATCH | `/api/m/<tool>/doc` | `{path, patch}` shallow merge, `a.b` keys allowed |
| DELETE | `/api/m/<tool>/doc` | `?path=items/abc` |
| GET | `/api/m/<tool>/clock` | last change time |
| POST | `/api/sample` | `{prompt, json?}` → `{text}` or `{json}` |
