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
Google Drive, and daily notebooks on [OneDrive](#onedrive-notebooks). A connection can include one or two notebooks behind one MCP
connector, including mixed providers or two targets under the same provider
account. Removing one workspace from Agent access revokes only that workspace
while keeping the other usable; re-enabling requires fresh authorization and
never revives old tokens.

On hosted workspace connections, `list_workspaces` reports the active
notebooks with their workspace key, label, provider and daily flag in display
order, plus the notebook's IANA `time_zone` when it is known. Read tools
accept `workspace` with an active workspace key or `"all"` and label results,
and `get_day`, `add_to_day` and `add_to_today` require an
explicit `workspace` whenever two notebooks are enabled (a single-notebook
connection defaults to its sole workspace). Single-notebook legacy profiles
keep their existing tool behavior and add one read-only tool, `get_notebook`,
which reports the provider, daily flag and `time_zone` so clients can resolve
today's date the way the app does.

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
2. Apply `migrations/0001` through `0007` to that database.
   `0006_mcp_workspace_connections.sql` adds customizable workspace connections
   and `0007_mcp_onedrive_profiles.sql` allows OneDrive notebooks. Both keep
   existing profiles, tokens, OAuth grants and write history.
3. Deploy the compatible MCP Worker before publishing the Pages UI that creates
   multi-workspace connections:
   - Apply the D1 migrations. Pages and Worker builds from `0007` on cannot
     read or save profiles without it, whichever provider is used. Earlier
     builds keep working after it.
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
Dropbox, Google Drive and OneDrive credentials for notebooks that agents still
use.

`MCP_PROFILE_SESSION_ENCRYPTION_KEY` is a Pages-only browser-session secret.
The Worker must share `MCP_PROVIDER_TOKEN_ENCRYPTION_KEY` with Pages, but does
not need the profile-session secret.

### OneDrive notebooks

Someone can give an agent the OneDrive folder that a workspace syncs with, alone
or together with another workspace. Connecting OneDrive for sync gives agents
nothing: the person has to turn on Agent access in **Settings → Assistant**, and
with more than one workspace select each one an agent may use. If
the workspace has no daily folder yet, Settings asks them to sync once first.

The grant covers one folder, identified by Microsoft's drive and folder IDs.
When access is turned on, Rivolo checks that the sign-in belongs to the account
the workspace syncs with, and that this account can open the folder.
Agents can read days and add text to them. They cannot replace or delete a day,
or open anything else in OneDrive. Choosing another folder or disconnecting
OneDrive in Settings turns access off first.

When an agent adds to a day, Rivolo marks its lines `Agent · <account name>` with
the date in the notebook's time zone. It sends the change on condition that the
file has not changed since it was read. If someone else saved meanwhile, it reads
the day again and adds to the new text. Repeating a call with the same
`operation_id` adds nothing. If OneDrive does not confirm whether a write was
saved, the call fails and that `operation_id` stays blocked, so a retry cannot
add the text twice.

The Microsoft app and permissions are the ones in
[OneDrive setup](../README.md#onedrive-optional). Agents need no further
permission. `Files.ReadWrite.All` reaches every file the account can edit, so the
one-folder limit is enforced by Rivolo, not by Microsoft. The Worker keeps its own
encrypted copy of the sign-in, so agents keep working when the browser is closed.

#### Turn it on

Do this in dev first, then in production. Dev and production have separate
databases, secrets and relays.

1. Back up the D1 database:
   `npx wrangler d1 export MCP_DB --remote --config wrangler.mcp.toml --env dev --output backup.sql`.
   The file holds account names and encrypted credentials, so store it safely.
2. Apply migration `0007_mcp_onedrive_profiles.sql`, then run
   `PRAGMA foreign_key_check`. It should return no rows.
3. Set `ONEDRIVE_CLIENT_ID` in `wrangler.mcp.toml` to the same value as Pages, and
   run `npx wrangler secret put ONEDRIVE_CLIENT_SECRET --config wrangler.mcp.toml --env dev`.
4. Optional: if you use [live updates](../README.md#live-updates-optional),
   uncomment the `DAILY_EVENTS` binding in `wrangler.mcp.toml`. Other open devices
   then show an agent's text within seconds. Without it, or if the relay is down,
   they find it at their next check, within minutes.
5. Deploy the Worker and Pages. Check that an existing Dropbox or Google Drive
   agent still works.
6. Set `ONEDRIVE_AGENT_ACCESS = "true"` in `wrangler.toml` for that environment
   and deploy Pages. Settings then offers OneDrive.

For production, leave out `--env dev`.

#### Turn it off

Remove `ONEDRIVE_AGENT_ACCESS` and deploy Pages. Nobody can then give agents
another OneDrive notebook, not even with a setup already under way, and existing
access keeps working. To stop that too,
remove `ONEDRIVE_CLIENT_ID` from `wrangler.mcp.toml` and deploy the Worker. OneDrive
tools then answer that OneDrive is temporarily unavailable, while Dropbox and
Google Drive keep working. People can still remove access in Settings.

Do not reverse migration `0007` or deploy a Worker from before it once OneDrive
access exists: that Worker cannot read those profiles. Fix forward instead.

If a person changes their Microsoft password or removes Rivolo's access, agents
are told to reconnect. The person then reconnects OneDrive in Settings and turns
Agent access on again.

Build the Worker without deploying:

```sh
npm run mcp:worker:build
```
