# 04 · OneDrive Agent Access

[Series and release checks](20261216-sync-plan.md) · Requires [daily folders](20261216-sync-02-onedrive-plan.md) and [live updates](20261216-sync-03-live-updates-plan.md)

## Goal

A user can grant an agent access to a selected OneDrive daily notebook, alone or alongside another workspace. Existing Dropbox and Google Drive grants retain their exact membership. Connecting OneDrive for sync alone grants no agent access.

## Implementation order

1. **Extend D1 forward.** Inspect the current migration tip. [0006](../migrations/0006_mcp_workspace_connections.sql) already owns workspace connections. Add the next free migration, provisionally `0007_mcp_onedrive_profiles.sql`. Adapt AIT's profile constraints to the current schema. Preserve profile and connection IDs, member order, target uniqueness, token hashes, OAuth grants, write history, foreign keys and indexes. Use canonical drive and folder IDs for OneDrive targets. Keep existing migrations immutable.
2. **Enable and revoke.** Adapt AIT's `functions/api/onedrive/mcp-enable.ts` to [workspace Agent Access](../src/lib/workspaceAgentAccess.ts). Resolve the selected workspace's signed-in account and verify the bound daily folder before granting access. Keep hosted credentials encrypted and separate from browser sessions. Require explicit selection for every member. Handle account replacement, workspace deletion, expiry and revocation without changing unrelated grants.
3. **Read and write.** Extend [hosted daily notes](../mcp/hostedDailyNotes.ts), [read tools](../mcp/readTools.ts), [write tools](../mcp/writeTools.ts) and the [Worker](../mcp/worker.ts). Reuse Graph path checks, conditional writes and the author format from plan 02. Preserve append and prepend semantics and idempotency across retries. Attribute agent edits using the verified profile. Refuse ambiguous targets, replacement writes and deletions.
4. **Notify clients.** Publish a verified day change after a committed write through the plan 03 relay. A failed notification must leave the successful write recorded. Retry delivery independently or allow inventory reconciliation to recover it. Bind the MCP Worker to the same environment's relay.
5. **Settings and guidance.** Show OneDrive eligibility, selected notebooks and revocation in the existing Agent Access controls. Explain how to prepare a daily folder when absent. Update the [MCP guide](../mcp/README.md) with setup, permissions, environment bindings and recovery.

## Proof and rollout

- Extend [migration tests](../src/test/mcpMigrations.test.ts) for an empty database and a populated 0006 database containing mixed providers, legacy profiles, multi-workspace grants and revoked credentials. Compare IDs and memberships before and after. Run foreign-key checks and exercise existing tokens through the Worker.
- Cover PAT and OAuth access, wrong-workspace denial, duplicate requests, simultaneous human edits, stale folder identity, revoked access, relay failure after commit and notification delivery to a second device. Verify exactly one insertion with intact existing content and attribution.
- Run the shared checks plus `npm run mcp:build`, `npm run mcp:worker:build` and `npm run test:mcp-runtime`. Check the built desktop and mobile Agent Access journey with one and two workspaces.
- Rehearse on local D1 first. Confirm the old Worker can use the expanded schema with OneDrive creation disabled. Back up the target D1 database before applying the migration in each environment. Apply to dev, deploy compatible Worker and Pages code, then enable OneDrive grants and verify existing clients. Repeat for production after dev sign-off.
- On failure disable new grants and OneDrive tool execution. Keep existing provider access available. Use a compatible Worker and a forward repair if needed. Avoid reversing the schema over newly created profiles.
