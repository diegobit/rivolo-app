# Rivolo Notes MCP

Local read-only MCP server for Rivolo notes. Set `RIVOLO_NOTES_FILE` to a single Markdown notebook, with entries separated by `<!-- day:YYYY-MM-DD -->` markers, or to a local copy of a daily sync folder. Daily folders may hold the day files directly or under year and month directories.

## Build

```sh
npm run mcp:build
```

## Run

Set `RIVOLO_NOTES_FILE` to your local Dropbox-synced Rivolo markdown file:

```sh
RIVOLO_NOTES_FILE="/Users/diego/Dropbox/path/to/inbox.md" npm run mcp:start
```

## MCP Client Config

```json
{
  "mcpServers": {
    "rivolo-notes": {
      "command": "node",
      "args": ["/path/to/rivolo-app/dist-mcp/mcp/index.js"],
      "env": {
        "RIVOLO_NOTES_FILE": "/path/to/inbox.md"
      }
    }
  }
}
```

opencode in ~/.config/opencode/opencode.jsonc

```
{
  "rivolo-notes": {
    "type": "local",
    "command": [
      "env",
      "RIVOLO_NOTES_FILE=/path/to/inbox.md",
      "node",
      "/Users/diego/code/dg/rivolo-app/dist-mcp/mcp/index.js"
    ],
    "enabled": true
  }
}
```

## Tools

- `get_system_prompt`
- `list_days`
- `get_day`
- `search_notes`
- `get_recent_days`
- `list_open_todos`
- `list_tags`
- `list_mentions`

The server has no network listener and no write tools. Access is controlled by the local user account and the configured file path.

## Hosted Worker

Hosted Agent access reads both single-file and daily notebooks on Dropbox and
Google Drive. A connection can include one or two notebooks behind one MCP
connector, including mixed providers or two targets under the same provider
account. Removing one workspace from Agent access revokes only that workspace
while keeping the other usable; re-enabling requires fresh authorization and
never revives old tokens.

On hosted workspace connections, `list_workspaces` reports the active
notebooks with their workspace key, label, provider and daily flag in display
order. Read tools accept `workspace` with an active workspace key or `"all"`
and label results, and `get_day`, `add_to_day` and `add_to_today` require an
explicit `workspace` whenever two notebooks are enabled (a single-notebook
connection defaults to its sole workspace). Single-notebook legacy profiles
keep their existing tool behavior unchanged.

Upgrading a Dropbox or Google Drive notebook in Settings moves its Agent
profile after the daily files sync and preserves existing OAuth grants and
tokens. Single-day tools read only that day; on a large daily notebook, use a
date range for searches if an unbounded scan exceeds the Worker's request
budget.

The hosted endpoint is a separate Cloudflare Worker at `/mcp`. It uses
Streamable HTTP and reads or additively writes the provider target saved by
Rivolo Settings. Clients can authenticate through Rivolo OAuth (`rva_...`
access tokens) or a personal token (`rvl_...`) created in Settings.

Before deploying:

1. Create one D1 database and replace the placeholder database id in both
   `wrangler.toml` (Rivolo Pages Settings APIs) and `wrangler.mcp.toml` (hosted
   MCP Worker). Both services must bind the same database as `MCP_DB`.
2. Apply `migrations/0001` through `0006` to that database
   (`0006_mcp_workspace_connections.sql` adds customizable workspace
   connections while preserving all existing single-profile tokens, OAuth
   grants, and write history).
3. Deploy the compatible MCP Worker before publishing the Pages UI that creates
   multi-workspace connections:
   - Apply D1 migration `0006_mcp_workspace_connections.sql`.
   - Deploy `wrangler.mcp.toml` so `/mcp` accepts both legacy single-profile and
     connection-backed credentials.
   - Deploy Cloudflare Pages with the updated Agent access UI.
4. Set Worker secrets:
   - `MCP_PROVIDER_TOKEN_ENCRYPTION_KEY` — exactly the same value used by Pages.
   - `GOOGLE_CLIENT_SECRET`.
5. Set the Pages secrets already required by Agent access:
   - `MCP_PROVIDER_TOKEN_ENCRYPTION_KEY`.
   - `MCP_PROFILE_SESSION_ENCRYPTION_KEY`.
   - Provider OAuth/cookie secrets used by the existing sync endpoints.
6. Route `mcp.rivolo.app` to the Worker and keep
   `MCP_ALLOWED_ORIGINS` restricted to trusted browser origins. Native MCP
   clients normally omit `Origin`.
7. Configure Cloudflare rate-limit or WAF rules for the OAuth registration,
   token, and authorization endpoints before enabling public OAuth. See
   [`docs/mcp-oauth.md`](../docs/mcp-oauth.md).

The scheduled Worker run cleans expired OAuth/setup state and refreshes idle
Dropbox and Google Drive credentials for notebooks that agents still use.

`MCP_PROFILE_SESSION_ENCRYPTION_KEY` is a Pages-only browser-session secret.
The Worker must share `MCP_PROVIDER_TOKEN_ENCRYPTION_KEY` with Pages, but does
not need the profile-session secret.

Build the Worker without deploying:

```sh
npm run mcp:worker:build
```
