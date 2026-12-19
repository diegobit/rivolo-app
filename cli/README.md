# Rivolo CLI

`rivolo` reads and appends notes in your Rivolo notebooks from a terminal, script, or coding agent on Linux and macOS.

Each invocation opens an HTTPS connection to the hosted Rivolo MCP Worker at `https://mcp.rivolo.app/mcp`, runs one command, prints the result, and exits. There is no local MCP server, no background daemon, no local notebook cache, and no provider login on your machine. The Worker handles cloud state, conflicts, and provider credentials. The CLI requires a network connection.

## Installation

Standalone binaries and SHA-256 checksums for Linux x64 (`rivolo-linux-x64`) and macOS arm64 (`rivolo-darwin-arm64`) are built as downloadable artifacts by the **CLI Binary Release** GitHub Actions workflow. Download the artifact for your platform, verify its `.sha256` file, rename it to `rivolo`, make it executable, and put it on your `PATH`:

```sh
sha256sum -c rivolo-linux-x64.sha256   # or: shasum -a 256 -c rivolo-darwin-arm64.sha256
chmod +x rivolo-linux-x64
mv rivolo-linux-x64 ~/.local/bin/rivolo
```

To build from source in this repository:

```sh
npm install
npm run cli:build     # compile the CLI
npm run cli:package   # produce standalone binaries
```

Run `rivolo --version` to confirm the installation.

## First-time login

1. In Rivolo Settings, open **Agent Access**, enable the notebooks this token should reach, and create a personal token (`rvl_...`). Give it read access (`notes:read`) for reading commands and write access (`notes:write`) for `add`.
2. On each machine, store the token locally:

```sh
rivolo login
```

`login` prompts with echo disabled and validates the token against Rivolo before replacing any working credential. On macOS it stores the token in the Keychain; on Linux in Secret Service (`secret-tool`). Credentials are stored per endpoint, so dev and production tokens do not overwrite each other.

For non-interactive setup, pipe the token on stdin:

```sh
printf '%s' "$MY_TOKEN" | rivolo login --stdin
```

The CLI never accepts a token as a command argument (`--token` is rejected) and does not print it in output.

### Headless use and environment variables

- `RIVOLO_TOKEN` supplies the token directly and takes precedence over the stored credential. Use it on headless servers or whenever OS credential storage is unavailable.
- `RIVOLO_MCP_URL` overrides the default endpoint. `--url <https-url>` does the same for a single invocation. Plain `http://` is accepted only for loopback hosts such as `http://localhost`.
- `rivolo auth status` checks which credential is in use, the endpoint, capabilities, and visible workspaces. `rivolo logout` removes only the locally stored credential for the active endpoint (it warns if `RIVOLO_TOKEN` is still set).

## Commands

Run `rivolo --help` for the full option list. Readable text is the default; add `--json` (or `-j`) for machine-readable output.

### Workspaces

```sh
rivolo workspaces
rivolo workspaces --json
```

Lists the notebooks this token can reach. Each entry includes a workspace key, label, provider, whether it is a daily notebook, and (when available) the notebook's IANA time zone.

When a token has one notebook, single-day commands use it automatically. When two or more notebooks are connected, `day`, `today`, and `add` require `--workspace <key>`. `search` and `todos` accept `--workspace all`; `day`, `today`, and `add` reject `all`.

### Reading

```sh
rivolo today --workspace WORKSPACE
rivolo day 2026-12-19 --workspace WORKSPACE
rivolo search "riunione" --workspace all --json
rivolo todos --workspace WORKSPACE
```

- `today` reads today's entry using the notebook's time zone, not the machine's.
- `day YYYY-MM-DD` reads one day's Markdown entry.
- `search [query]` searches notes. Quote multi-word queries. Options: `--workspace <key|all>`, `--filter open-todos|tags|mentions|headings`, `--from YYYY-MM-DD`, `--to YYYY-MM-DD`, `--limit 1-100`. A query or `--filter` is required. Combined searches label matches by workspace and report unavailable workspaces.
- `todos` lists open Markdown todos. Options: `--workspace <key|all>`, `--from`, `--to`, `--limit 1-100`.

An empty search or todo list is still a successful command and exits `0`.

### Adding notes

`add` appends Markdown to today or to a specific day. Writes are additive only.

```sh
rivolo add "Chiamare Marco domani" --workspace WORKSPACE
rivolo add "Nota importante" --workspace WORKSPACE --prepend
rivolo add "Nota per lunedì" --workspace WORKSPACE --day 2026-12-21
```

Use `--stdin` for multi-line Markdown or text containing shell-sensitive characters:

```sh
rivolo add --workspace WORKSPACE --stdin <<'EOF'
## Meeting notes
- Follow up with Marco
- Review **budget**
EOF
```

Options:

- `--workspace <key>`: required when two notebooks are connected; `all` is rejected.
- `--day YYYY-MM-DD`: target a specific date instead of today.
- `--prepend`: insert at the start of the day instead of appending.
- `--stdin`: read content from stdin; cannot be combined with positional text.
- `--operation-id <id>`: supply an explicit idempotency key (8-128 characters, starting with a letter or digit, made of letters, digits, `.`, `_`, `:`, `-`).

On success the CLI prints the confirmed workspace, date, and position; with `--json` the response includes `operation_id`, `workspace`, `day_id`, `position`, and `created`.

## Output and exit codes

Without `--json`, results are readable text. With `--json`, a successful command writes exactly one JSON value to stdout. Diagnostics go to stderr. Errors are structured JSON on stderr in JSON mode and readable messages otherwise. The CLI never prompts in non-interactive mode.

| Exit code | Name | Meaning |
|---|---|---|
| `0` | `OK` | Command succeeded, including an empty search or todo list. |
| `1` | `INTERNAL` | Unexpected internal error. |
| `2` | `USAGE` | Invalid command, option, date, limit, empty note content, ambiguous workspace selection, or unsupported `--workspace all`. |
| `3` | `AUTH` | Missing, invalid, or revoked token, insufficient `notes:read`/`notes:write` permission, or unavailable credential store. |
| `4` | `TRANSPORT` | Network failure, timeout, or unreachable/MCP transport error. |
| `5` | `TOOL` | Tool or server-side failure, such as no enabled notebooks, a provider connection that needs reconnecting, or an unknown notebook time zone. |
| `6` | `UNCERTAIN_WRITE` | A write was dispatched but delivery could not be confirmed. The note may already be saved. |

### Safe write retries

Every `add` submission gets one operation ID, either generated by the CLI (`rvl-cli-<uuid>`) or supplied with `--operation-id`, and the Worker uses it to deduplicate retries. When the destination date is pinned (an explicit `--day`, or today resolved through the notebook time zone), the CLI retries once automatically on a transient transport failure with the same arguments and operation ID.

If delivery still cannot be confirmed, or if the write was undated and cannot be safely retried automatically, the CLI exits `6` (`uncertain_write`). The error reports the `operation_id`, workspace, date (when known), and position, and includes a replay hint. Replay the same command with the exact returned `--operation-id`, the same `--day` if one was returned, and the same content and position. Do not generate a new operation ID, or the note may be duplicated. Reusing the same ID makes the retry safe whether or not the first attempt reached the notebook.

Scripts that manage their own retries can pass `--operation-id` up front and reuse it across attempts.

## Upgrades, token rotation, and revocation

- **Upgrade:** replace the `rivolo` executable with the newer release binary and verify with `rivolo --version`. Stored credentials are kept.
- **Rotate a token:** create a new token in Rivolo Settings -> Agent Access, then run `rivolo login` (or `rivolo login --stdin`) on the machine. The new token is validated before it replaces the old stored one. Revoke the old token once the new one works.
- **Revoke access:** revoke or delete the token in Rivolo Settings -> Agent Access. The next CLI call using it fails with exit code `3` (`auth_invalid` or `auth_forbidden`). Use a separate token per machine so each one can be revoked independently.
- **Log out locally:** `rivolo logout` deletes only the local credential for the current endpoint. It does not revoke the token on Rivolo. Revoke it in Settings if it should stop working everywhere. If `RIVOLO_TOKEN` is still exported, the CLI warns that it will keep authenticating.

## Sync caveats

The CLI reads and writes cloud state through the Worker. Edits made in the Rivolo app that have not synced to the cloud are invisible to the CLI until they sync. A successful `add` confirms the cloud operation, not delivery to every open device; other devices see the change after they sync. The CLI does not keep a local cache or an offline write queue, so reads and writes fail when the network is unavailable.

## Troubleshooting

- **`auth_invalid` or `auth_forbidden` (exit `3`):** the token is wrong, expired, revoked, or lacks `notes:read`/`notes:write`. Create a suitable token in Rivolo Settings -> Agent Access and run `rivolo login` again. `rivolo auth status` shows the active endpoint, token source, and capabilities.
- **`provider_reconnect` (exit `5`):** the Rivolo token is valid, but the Worker can no longer use the cloud provider connection behind a notebook (Dropbox, Google Drive, or OneDrive). Reconnect that provider in Rivolo, then retry. Logging in again with the CLI does not fix this.
- **`credential_store` (exit `3`) on headless Linux:** `rivolo login` and stored credentials need `secret-tool` and a running Secret Service (D-Bus session keyring). On servers or containers without one, set `RIVOLO_TOKEN` instead. On a desktop, install `libsecret` so `secret-tool` is available.
- **Missing time zone on legacy tokens:** older single-notebook tokens do not expose a notebook time zone. `today` fails with exit `5`; use `rivolo day YYYY-MM-DD` with an explicit date, or create a workspace token in Rivolo Settings to use `today`. For `add` without `--day`, an undated legacy write cannot be retried automatically across midnight, so pass `--day YYYY-MM-DD` when retrying or scripting writes.
- **Ambiguous workspace (exit `2`):** two notebooks are connected. Run `rivolo workspaces --json` and pass `--workspace <key>`.
- **`--url` or `RIVOLO_MCP_URL` rejected (exit `2`):** the endpoint must be HTTPS without credentials, query parameters, or fragments. HTTP is allowed only for localhost testing. Remember credentials are stored per endpoint, so a dev override needs its own login or `RIVOLO_TOKEN`.
