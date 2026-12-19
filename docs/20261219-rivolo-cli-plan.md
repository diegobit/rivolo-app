# Rivolo CLI

## Goal

Run `rivolo` from a terminal, script or coding agent on Linux and macOS. Each invocation connects over HTTPS to the existing hosted [MCP Worker](../mcp/README.md#hosted-worker), prints the result and exits. No local server, listener, background sync, provider login or per-agent MCP configuration. The first release requires a network connection.

## First use

Enable Agent Access for the intended notebooks in Rivolo Settings and create a personal token. On each machine, install the executable and run the following commands. Replace WORKSPACE with a key printed by the second command.

```sh
rivolo login
rivolo workspaces
rivolo today --workspace WORKSPACE
rivolo search "riunione" --workspace all --json
rivolo todos --workspace WORKSPACE
rivolo add "Chiamare Marco domani" --workspace WORKSPACE
rivolo day 2026-12-19 --workspace WORKSPACE
```

Login prompts for the token with echo disabled. Subsequent invocations reuse it. Agents running as the same user with access to the credential can act on the same notebooks. Use separate tokens for machines that need independent revocation.

## Implementation order

1. **Prove the remote connection.** Build a small TypeScript client under `cli/` using the MCP SDK's Streamable HTTP client. Use the deployed production endpoint by default. Keep test credentials isolated from production. Initialize, discover tools, call `list_workspaces` and `get_day`, then close the transport even on failure. Verify the actual response shapes and MCP tool errors against dev before building formatters. No new REST endpoints or Worker deployment expected for this step.
2. **Handle credentials.** Validate the token before replacing a working login. Use macOS Keychain or Linux Secret Service. Support `RIVOLO_TOKEN` for headless use, with precedence over saved credentials. Never accept a token as a command argument or print it in logs. Provide `rivolo auth status` and `rivolo logout`. Logout removes the local credential only. Explain how to revoke it in Settings and distinguish an invalid token from a provider that needs reconnection.
3. **Implement reads.** Map commands to [read tools](../mcp/readTools.ts) as shown below. Accept the sole workspace by default. Require a key for single-day reads with two workspaces. Label combined results. Support date bounds on searches to limit large scans. Preserve Markdown in day output.
4. **Resolve today's date.** The current workspace listing does not expose a time zone. Before shipping `today`, verify whether another existing response provides it. If needed, add the notebook's IANA time zone to workspace metadata in a backward-compatible Worker change. Use the same calendar rules as [add_to_today](../mcp/writeTools.ts). Test around midnight with the machine and notebook in different zones. Explicit dates work independently of this step.
5. **Implement additive writes.** Accept Markdown as a positional argument or via `--stdin`. Default to append and support `--prepend`. Require a workspace key when two are connected. Reject `all` for writes. Generate one operation ID per submission and reuse it across retries. Allow scripts to supply `--operation-id`. On uncertain delivery, report the ID and destination for recovery. Verify retry behavior across midnight before automatically retrying undated writes. Print the confirmed workspace, date and position on success.
6. **Package and document.** Produce standalone binaries for Linux x64 and macOS arm64 first. Smoke-test on clean machines without Node or a local MCP process. Document installation, upgrades, token rotation, examples and troubleshooting. Add a short optional agent skill covering workspace selection, JSON output and safe retries.

| Command | Hosted tool |
|---|---|
| workspaces | list_workspaces |
| day YYYY-MM-DD, today | get_day |
| search QUERY | search_notes |
| todos | list_open_todos |
| add TEXT | add_to_today |
| add TEXT --day YYYY-MM-DD | add_to_day |

## Automation contract

Use readable text by default. With `--json`, print one JSON result to stdout on success. Send diagnostics to stderr, with structured errors in JSON mode. Return zero for successful empty searches and nonzero for invalid input, authentication, transport or tool failures. Never prompt in noninteractive mode. Report missing workspace selection with the available keys.

## Sync and release checks

The Worker reads cloud state. Unsynced app edits remain invisible to the CLI. A successful write confirms the cloud operation, not delivery to every open device. Keep conflict handling and provider credentials in the Worker. Avoid a local notebook cache or offline write queue.

- Follow [test ownership](../tests/AGENTS.md). Cover argument parsing, JSON, credential precedence, revoked access, offline errors and ambiguous destinations with fixtures.
- On dev, use disposable notebooks with one and two workspaces. Verify reads and additive writes on Dropbox, Google Drive and OneDrive, including a mixed-provider connection. Confirm the other notebook remains unchanged.
- Edit the same day in the app while adding from the CLI. Confirm both edits survive reconciliation. Simulate a lost response and replay the same operation ID. Check that the entry appears once. Verify the app sees it after sync and record whether a refresh was needed.
- Run a command from a coding agent with its Rivolo MCP integration disabled. Confirm that the executable exits without a listener or child process and that credentials stay out of output.
- Ship through dev before main. Defer browser OAuth, direct provider access and offline mode until a concrete use case requires them.
