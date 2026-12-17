<p align="center">
  <img src="docs/logo.png" alt="Rivolo" width="180" />
</p>

<p align="center"><em>The no-notes notes app 💧</em></p>

Rivolo (REE-voh-loh) is the Italian word for "small stream". Every day, you write your thoughts, ideas, notes and todos without organizing anything. Whenever you need to find something complex, just ask the LLM to surface what you need.

Try it here: [rivolo.app](https://rivolo.app)

Rivolo is a local-first PWA deployed on Cloudflare Pages. Notes, settings, AI requests, and cloud file transfers normally run in the browser. Same-origin Pages Functions exchange and refresh Google Drive, Dropbox and OneDrive OAuth credentials; normal browser sync does not send note contents through Rivolo's backend. AI prompts and relevant notes are sent only when you ask, directly to the provider you select: Gemini, Anthropic, OpenAI, or your own OpenAI-compatible endpoint. Dropbox, Google Drive or OneDrive receives notes only if you enable that sync provider. Custom endpoints must be reachable from the device and allow Rivolo's browser origin, headers, and HTTPS connection; on a phone, `localhost` refers to the phone itself.

Hosted MCP Agent access is optional and changes that boundary: when a user enables it in Settings, Rivolo stores an encrypted provider credential and target metadata in Cloudflare D1. The authenticated MCP Worker then downloads and, for additive tools, uploads that user's configured cloud Markdown file or daily files. D1 stores credentials, profiles, tokens, and operation metadata—not the notes themselves.

> [!NOTE]
> The app was completely developed with coding agents. I use it daily. I wrote about this [here](https://diegobit.com/post/rivolo).

## MCP

Rivolo supports two MCP modes:

- **Local:** a read-only stdio server that queries a local Rivolo Markdown file or a synced daily notebook folder. Build it with `npm run mcp:build`, then point your MCP client at `dist-mcp/mcp/index.js` with `RIVOLO_NOTES_FILE` set to the file or folder.
- **Hosted:** a multi-user Streamable HTTP server at `https://mcp.rivolo.app/mcp`. Each user enables Agent access for their Dropbox, Google Drive or OneDrive notebook in Rivolo Settings. Clients authenticate with Rivolo OAuth or a personal access token created in Settings. Hosted writes are additive: append by default, with optional prepend; they never replace or delete a day.

The hosted server reads only the last cloud-synced state. It exposes the local read tools plus `add_to_day` and `add_to_today`, and uses durable `operation_id` replay protection for writes. See [the MCP guide](mcp/README.md) for tools and local client configuration, and [the OAuth notes](docs/mcp-oauth.md) for the hosted authorization design.

## Run

```bash
npm install
npm run dev
```

The Vite server is sufficient unless you are testing Google Drive, Dropbox or OneDrive authentication. To run the built app and its Pages Functions together:

```bash
npm run build
npx wrangler pages dev dist
```

## Build

```bash
npm run build
npm run preview
```

## Hashtag suggestions

While writing a note, type a hashtag prefix such as `#ne` to see matching tags already used in the notebook. Choose with Up/Down and Enter, Tab, or a click/tap; Escape dismisses the suggestions. New tags remain free-form. Suggestions use a derived SQLite index of all locally stored days, plus the current unsaved draft. Import, sync, date changes and deletions mark affected days for incremental reindexing. The index is rebuilt from notes as needed; it does not rename tags or create a fixed project catalog. Case and Unicode normalization deduplicate suggestions while preserving the original note text.

## Cloud sync setup

> Only needed if you run your own copy of Rivolo and want Google Drive, Dropbox or OneDrive sync. The hosted app at [rivolo.app](https://rivolo.app) already has Google Drive and Dropbox configured. OneDrive is optional and appears in Settings only where a Microsoft app is configured.

All providers work the same way. Two kinds of values:

- **Public** (client ids, allowed origins) — kept in `wrangler.toml`, already committed for `localhost` and `rivolo.app`. Swap in your own ids there.
- **Secret** (client secrets, encryption keys) — never in the repo. Put them in a local `.dev.vars` file for development, and add them as encrypted secrets in the Cloudflare Pages dashboard for production. Start from `.dev.vars.example`. Any long random string works for the encryption keys.

### Google Drive

Create a Google Cloud OAuth web client, enable the Google Drive API, and list your app's origins (`localhost` and your domain) as authorized JavaScript origins. Rivolo asks only for the `drive.file` scope and manages a single `/rivolo/inbox.md` file, or a daily folder next to it after the upgrade below. Daily sync works across devices on the same Google account.

Secrets you'll need:

```bash
GOOGLE_CLIENT_SECRET=...
GOOGLE_TOKEN_ENCRYPTION_KEY=...
```

One gotcha: if the Google consent screen stays in Testing mode, sign-ins expire after seven days. Publish it before relying on sync.

### Dropbox

Create a Dropbox app with `files.content.read` and `files.content.write` access, and add your callback URLs (`https://rivolo.app/auth/dropbox/callback` and the `localhost` equivalent). Dropbox needs no client secret — just one encryption key:

```bash
DROPBOX_TOKEN_ENCRYPTION_KEY=...
```

### OneDrive (optional)

Without these values, Rivolo hides OneDrive and everything else works as before.

1. In Microsoft Entra, register an app that supports **accounts in any organizational directory and personal Microsoft accounts**.
2. Add a **Web** platform with the callback `https://<your domain>/auth/onedrive/callback`, plus the `http://localhost:8788` equivalent for development. Every hostname you sign in from needs its own callback.
3. Add the delegated Microsoft Graph permissions `User.Read`, `Files.ReadWrite.All` and `offline_access`. Shared folders need `Files.ReadWrite.All`. Some organizations require an administrator to approve it.
4. Create a client secret, and note when it expires.

Set the public values separately for each environment in `wrangler.toml`. `ONEDRIVE_ALLOWED_ORIGINS` is already there; add your client ID beside it:

```toml
ONEDRIVE_CLIENT_ID = "..."
```

Keep the other two on the server, as you do for the other providers:

```bash
ONEDRIVE_CLIENT_SECRET=...
ONEDRIVE_TOKEN_ENCRYPTION_KEY=...
```

#### Using a OneDrive folder

A OneDrive notebook is a folder with one Markdown file per day, arranged by year and month. The default is `/Rivolo`. To share a notebook, share the folder with edit access and have each person enter its link in **Settings → Cloud sync → OneDrive**. Each workspace needs its own folder: Rivolo refuses a folder that another workspace on the device uses, or one inside or around it.

Rivolo saves the writer's Microsoft account name and the edit date with each line, in a comment at the end of the day's file. Everyone with access to the folder can see them. Dropbox and Google Drive files do not contain this.

Changes arrive when the app starts, every few minutes while it is open, and when you return to it or reconnect. With [live updates](#live-updates-optional) they also arrive within seconds. If the first sync finds different notes for the same day, Rivolo keeps both copies and asks which to use. A single Markdown file cannot be used as a OneDrive notebook, and Rivolo does not change one if you choose it. Agents can read and add to a OneDrive notebook if the site [allows it](#onedrive-notebooks-for-agents-optional) and you turn on Agent access for that workspace.

#### Turning OneDrive off

To roll back, remove `ONEDRIVE_CLIENT_ID` first. This hides OneDrive for new users and stops token refreshes, so uploads stop once the current access tokens expire, usually within 90 minutes. Then deploy the earlier build. Do not ask people to clear site data: unsent edits and the saved folder stay in the browser's database, and sync continues from them when OneDrive returns. Files already in OneDrive stay there.

### Upgrade Dropbox or Google Drive to daily sync

Open **Settings → Cloud sync**, select the connected provider, then choose
**Upgrade to daily sync**. Rivolo stores one Markdown file per day in a folder
named after the original file, such as `inbox.rivolo-daily`. Dropbox organizes
days by year and month; Google Drive stores them directly in the folder. The
original Markdown file stays in place but is no longer updated. The daily
folder keeps a snapshot of it, so edits and day deletions that older devices
still make to the original file are applied during full sync. A day this device
changed since the upgrade is kept. Upgrade your other devices too.

Daily sync uploads only the days you change and merges concurrent line edits
on the same day. It checks the provider when the app starts, every few minutes
while it is open, and when you return to it.

Dropbox writes are revision-checked. Google Drive checks revision history after
each write and keeps the day pending when it cannot verify the result. If two
devices create the same Drive day at once, Rivolo keeps both files and reports
the duplicate: merge the copies and move the extra file out of the folder
before retrying.

If hosted Agent access is enabled, Rivolo moves its profile to the daily folder
after the first sync. If that step is interrupted, choose **Move Agent access to
daily sync** in Settings. Manual export still produces one Markdown notebook.

### Live updates (optional)

Notebooks that sync by day can tell other open devices which day changed, so an edit appears there within seconds. This needs one extra Cloudflare Worker, `workers/daily-events`. Without it, devices find changes when they start, every few minutes, and when you return to them. Single-file notebooks always sync that way.

The Worker passes on the provider's file ID, the day, its revision and the kind of change. For a file that is gone it passes on only the day and a hash that identifies the notice. It never receives note text, author names or provider credentials. Before a device can listen, and before each change is passed on, a Pages Function uses that device's provider access token to check that it can open the notebook folder. The token is not stored. A listener has to pass that check again every 10 minutes.

Production and dev use separate Workers with separate data. For each environment, deploy the Worker before its binding. A Pages deployment fails when its binding names a Worker that does not exist:

```bash
npx wrangler deploy --config workers/daily-events/wrangler.toml --env dev         # then --env production
```

Then uncomment the matching `DAILY_EVENTS` binding in `wrangler.toml` and deploy Pages. To announce what agents add as well, uncomment it in `wrangler.mcp.toml` and deploy the MCP Worker. The Function reuses each provider's allowed origins and token encryption key, so there is nothing else to set.

To try it locally, run the Worker and the built app in two terminals:

```bash
npx wrangler dev --config workers/daily-events/wrangler.toml
npx wrangler pages dev dist --do DAILY_EVENTS=DailyEvents@rivolo-daily-events-local
```

To turn live updates off, remove the Pages and MCP Worker bindings and deploy both. Devices go back to checking every few minutes; a device already listening stops within 10 minutes. Changes that were not announced yet stay in each device's database and are announced if live updates return. Delete the Worker only after the binding is gone.

## Hosted MCP deployment

> Only needed when self-hosting the online, multi-user MCP server. The Pages app and MCP Worker must use the same D1 database and the same `MCP_PROVIDER_TOKEN_ENCRYPTION_KEY`.

### Dev / preview environment

The MCP branch preview uses `https://mcp-dev.rivolo.app/mcp` and the separate
`rivolo-mcp-dev` D1 database. Pages selects `[env.preview]`; Worker commands
must include `--env dev`. Production keeps its own database and secrets.

```bash
npx wrangler d1 migrations apply MCP_DB --remote --config wrangler.mcp.toml --env dev
npx wrangler deploy --config wrangler.mcp.toml --env dev
```

Set preview secrets in the Pages project's Preview environment. The Worker
needs `MCP_PROVIDER_TOKEN_ENCRYPTION_KEY` (identical to Pages Preview) and
`GOOGLE_CLIENT_SECRET`. Pages Preview also needs
`MCP_PROFILE_SESSION_ENCRYPTION_KEY`, `GOOGLE_TOKEN_ENCRYPTION_KEY`, and
`DROPBOX_TOKEN_ENCRYPTION_KEY`. Use separate encryption keys from production.

The current OAuth issuer is the stable MCP branch preview:
`https://codex-mcp-experimental.rivolo.pages.dev/api/mcp/oauth`.
Complete provider login and Agent access setup on that same hostname.
When moving testing to `dev.rivolo.pages.dev`, update the issuer in both
preview and dev Worker configuration and redeploy both. Provider OAuth
settings must allow the chosen app origin and Dropbox callback URL.

`VITE_MCP_ENDPOINT` selects the endpoint displayed in Settings at build time.
Pages Preview uses the dev endpoint; Production uses the production endpoint.
The Worker is deployed separately from Pages; pushing a branch does not
redeploy it. Use a test notes file: a separate D1 database does not isolate a
Dropbox/Google file that you deliberately select in both environments.

The remaining instructions below describe production provisioning. Do not
replace the dev database binding or copy production secrets into Preview.

### 1. Verify and build

```bash
npx wrangler whoami
npm test
npm run lint
npm run build
npm run mcp:build
npm run mcp:worker:build
```

### 2. Create and configure D1

Create the database:

```bash
npx wrangler d1 create rivolo-mcp
```

Copy the returned `database_id` into all three D1 binding blocks:

- the top-level `MCP_DB` binding in `wrangler.toml`;
- the production `MCP_DB` binding in `wrangler.toml`;
- the `MCP_DB` binding in `wrangler.mcp.toml`.

These three production/default entries must contain the same production database ID. Keep `[env.preview]` and `[env.dev]` bound to the separate dev database. Do not deploy while the placeholder `00000000-0000-0000-0000-000000000000` remains.

### 3. Apply and verify migrations

List the pending migrations, apply them remotely, then confirm that none remain:

```bash
npx wrangler d1 migrations list MCP_DB --remote --config wrangler.mcp.toml
npx wrangler d1 migrations apply MCP_DB --remote --config wrangler.mcp.toml
npx wrangler d1 migrations list MCP_DB --remote --config wrangler.mcp.toml
```

The initial deployment applies every file in `migrations/`. Wrangler asks for confirmation and captures a backup before applying migrations. Verify the resulting schema and foreign keys:

```bash
npx wrangler d1 execute MCP_DB --remote --config wrangler.mcp.toml --command "SELECT name, type FROM sqlite_master WHERE name LIKE 'mcp_%' ORDER BY type, name;"
npx wrangler d1 execute MCP_DB --remote --config wrangler.mcp.toml --command "PRAGMA foreign_key_check;"
```

`PRAGMA foreign_key_check` should return no rows. For future releases, commit a new numbered migration and run the same `list` → `apply` → `list` sequence before deploying code that depends on it. Never edit a migration that has already been applied in production.

### 4. Configure secrets

Generate two different high-entropy values and save them in a password manager. `MCP_PROVIDER_TOKEN_ENCRYPTION_KEY` must be identical on Pages and the Worker; `MCP_PROFILE_SESSION_ENCRYPTION_KEY` belongs only to Pages.

```bash
openssl rand -base64 48
openssl rand -base64 48
npx wrangler pages secret put MCP_PROVIDER_TOKEN_ENCRYPTION_KEY --project-name rivolo
npx wrangler pages secret put MCP_PROFILE_SESSION_ENCRYPTION_KEY --project-name rivolo
```

The two `secret put` commands prompt for the values. Paste the first generated value for `MCP_PROVIDER_TOKEN_ENCRYPTION_KEY` and the second for `MCP_PROFILE_SESSION_ENCRYPTION_KEY`.

Deploy the Worker once, without attaching its public custom domain yet, and then set its secrets:

```bash
npx wrangler deploy --config wrangler.mcp.toml
npx wrangler secret put MCP_PROVIDER_TOKEN_ENCRYPTION_KEY --config wrangler.mcp.toml
npx wrangler secret put GOOGLE_CLIENT_SECRET --config wrangler.mcp.toml
```

Paste the same first generated value when the Worker prompts for `MCP_PROVIDER_TOKEN_ENCRYPTION_KEY`. The last command prompts for the existing Google OAuth client secret. Cloudflare does not reveal existing secret values, so keep the source value in a password manager or local untracked `.dev.vars` file. Dropbox does not require a client secret.

#### OneDrive notebooks for agents (optional)

Agents cannot use OneDrive until you turn it on for each environment. [The MCP guide](mcp/README.md#onedrive-notebooks) has the order to follow and how to turn it off.

### 5. Protect the OAuth endpoints

Before public rollout, configure Cloudflare WAF or rate-limiting rules for:

- `/api/mcp/oauth/register`—the strictest rule, because successful requests create D1 rows;
- `/api/mcp/oauth/token`—protect against credential guessing and refresh-token abuse;
- `/api/mcp/oauth/authorize`—limit automated consent/request abuse.

Also arrange periodic deletion of expired authorization codes and old revoked token families. Application validation remains required; edge rules are an additional abuse boundary.

### 6. Route and deploy

Attach `mcp.rivolo.app` as a custom domain for the `rivolo-mcp` Worker. Keep `MCP_ALLOWED_ORIGINS` restricted to trusted browser origins; native MCP clients normally omit the `Origin` header.

This repository uses Git-integrated Pages deployments: `dev` creates a preview and `main` deploys production. Push and verify `dev` first, then promote the same commit to `main`.

```bash
git push origin dev
# Verify the Cloudflare Pages preview build and Worker discovery/auth behavior.
git switch main
git merge --ff-only dev
git push origin main
git switch dev
```

### 7. Smoke-test production

Verify these URLs first:

- `https://mcp.rivolo.app/.well-known/oauth-protected-resource/mcp` returns protected-resource metadata;
- an unauthenticated request to `https://mcp.rivolo.app/mcp` returns `401` with a `WWW-Authenticate` discovery challenge;
- `https://rivolo.app/.well-known/oauth-authorization-server/api/mcp/oauth` returns authorization-server metadata.

Then enable Agent access in Rivolo Settings and test both authentication paths:

1. create a personal token and connect a client with `Authorization: Bearer rvl_...`;
2. connect an OAuth-capable client and complete the Rivolo consent screen;
3. run a representative read, append, prepend, and repeated `operation_id` call;
4. verify the app sees the cloud edit when it returns to the foreground;
5. repeat with disposable Dropbox and Google Drive accounts before broad rollout.

Do not log bearer tokens, OAuth codes, provider refresh tokens, or note contents. Revoking Agent access destroys the stored provider credential and revokes its personal tokens and OAuth grants.

## Testing

Use Node 24 or newer, then run `npm ci` and
`npx playwright install chromium webkit` once. On Linux CI, install browser system
dependencies with `npx playwright install --with-deps chromium webkit`.

```bash
npm test                 # Fast contracts and real storage/handler integration
npm run lint
npm run test:e2e         # Build, then Chromium desktop and mobile WebKit journeys
npm run test:mcp-runtime # Shipped Worker + migrations in local workerd/D1
npm run test:events-runtime # Live updates: Pages Function + Worker + browser client in local workerd
```

`npm run test:e2e:built` reuses an existing build. Browser fixtures use synthetic
notes and local credentials; external provider/model HTTP is deterministic.
They never need your cloud account or installed app storage. Browser failures
retain traces, video and screenshots in `test-results/`; the HTML report is in
`playwright-report/`. CI uploads both. Chromium checks the generated service
worker offline; WebKit offline emulation is currently inconclusive because of
[Playwright issue 42775](https://github.com/microsoft/playwright/issues/42775).

The [journey manifest](docs/testing/journeys.md) defines independent outcomes and
evidence for agent exploration. Invoke the repository's `agentic-qa-tests` skill
for testing, fresh verification, confirmed-bug plans and inconclusive reporting.
It writes ignored scratch runs under `tests/agentic-qa-tests/runs/`; those files
and browser specs are excluded from Vitest. Agent exploration supplements the
deterministic gates. Installed iOS/Mac PWA close behavior and live model quality
require separate, explicitly recorded checks.

The audit independently confirmed immediate-reload note loss before the editor
save debounce. Run `npm run test:pwa-interruption` for its maintained browser
reproduction; it currently exits nonzero on both engines. It is separate from the
green normal-save gate, keeps the intended latest-text assertion, and belongs to
the existing PWA-close follow-up. See [the QA receipt](docs/testing/agent-qa-run.md).

## Debugging

Set `VITE_DEBUG_LOGS=true` to enable verbose logging.

## Credits

UI icons are from Phosphor Icons: https://phosphoricons.com/
