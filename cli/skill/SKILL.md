---
name: rivolo-cli
description: Read and append Markdown notes in Rivolo notebooks with the `rivolo` CLI. Use for reading workspaces, a day or today's note, searching notes, listing open todos, or adding notes from a terminal or agent, with JSON output and safe idempotent retries.
---

# Rivolo CLI

Use the `rivolo` command to read and append notes in Rivolo. Each call connects directly over HTTPS to `https://mcp.rivolo.app/mcp`. There is no local server or daemon.

## Basic rules

- Always pass `--json` when an agent runs the CLI. Parse stdout for the result. Errors and diagnostics go to stderr, as structured JSON in JSON mode.
- Never print, log, echo, or pass `RIVOLO_TOKEN` on the command line. Authenticate beforehand with `rivolo login` / `rivolo login --stdin` or an inherited `RIVOLO_TOKEN` environment variable.
- Start with `rivolo workspaces --json` to discover workspace keys, labels, providers, and whether each is a daily notebook. Use a key from that output; never guess one.

## Choosing a workspace

- If only one notebook is connected, `day`, `today`, and `add` use it automatically.
- If two or more notebooks are connected, pass an explicit `--workspace <key>` to `day`, `today`, and `add`.
- `search` and `todos` accept `--workspace <key>` or `--workspace all`. Never pass `--workspace all` to `day`, `today`, or `add`; those commands reject it.
- Check `warnings` and `unavailable_workspaces` in JSON responses. Do not assume an omitted notebook was searched when it is listed as unavailable.

## Common commands

```sh
rivolo workspaces --json
rivolo today --workspace KEY --json
rivolo day 2026-12-19 --workspace KEY --json
rivolo search "query" --workspace all --json
rivolo todos --workspace KEY --json
```

- Use `--from YYYY-MM-DD` and `--to YYYY-MM-DD` on `search` and `todos` for large daily notebooks so the scan stays fast. `--limit` is 1-100.
- `today` uses the notebook's time zone. For an exact date, use `day YYYY-MM-DD`.
- An empty result set is successful (exit `0`), not an error.

## Adding notes safely

- Writes are additive only. Append by default; use `--prepend` only when the note belongs at the start of the day.
- Write only content the user asked for. Never invent text, dates, or workspaces.
- Use `--stdin` for multi-line Markdown or content with quotes, backticks, or shell characters:

```sh
rivolo add --workspace KEY --stdin --json <<'EOF'
He asked for this exact Markdown
EOF
```

- Pass `--day YYYY-MM-DD` when the user gave an explicit date. Without it, `add` writes to today in the notebook time zone.
- The CLI generates an operation ID for you unless you pass `--operation-id <id>`.

## Handling exit codes and retries

| Code | Meaning | Action |
|---|---|---|
| `0` | Success | Parse stdout JSON. |
| `2` | Usage error | Fix arguments, dates, or workspace selection. |
| `3` | Auth error | Token missing, invalid, revoked, or lacking permission; ask the user to check Rivolo Settings -> Agent Access or re-login. Do not retry blindly. |
| `4` | Transport error | Network or endpoint failure. For reads, retrying later is safe. For writes, follow the exit `6` rule if no result was returned. |
| `5` | Tool error | Server-side failure, provider reconnect needed, or missing notebook time zone. Report it; do not loop. |
| `6` | Uncertain write | Delivery could not be confirmed; the note may already be saved. Replay safely as described below. |

On exit `6` (error code `uncertain_write`), the error JSON includes `operation_id`, `workspace` when known, `day_id` when known, and `position`. Replay the same `rivolo add` with the exact returned `--operation-id`, the returned `--day` if present, and the same text, workspace, and position. Never generate a new operation ID for a replay, and never resend with changed content. If the replay succeeds with `"recovered": true` or normal success, do not add the note again. If retries keep returning `6`, report the operation ID and destination to the user instead of duplicating the write.
