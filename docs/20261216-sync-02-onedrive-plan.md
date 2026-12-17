# 02 · OneDrive daily folders and authors

[Series and release checks](20261216-sync-plan.md) · [Next · Live updates](20261216-sync-03-live-updates-plan.md)

## First usable release

A user can connect a Microsoft account to the workspace selected in Settings, choose a dedicated folder by path or sharing link, and sync daily Markdown files with another device. This release must work with the relay and Agent Access disabled.

## Implementation order

1. **Make sign-in optional.** Adapt AIT's `functions/_lib/oneDriveOAuth.ts`, config, exchange, token and disconnect routes, callback and `oneDriveAuth.ts`. Use [connection slots](../src/lib/connectionSlot.ts) and the [token cache](../src/lib/syncAuth.ts). Bind sign-in to the starting workspace, validate the returned account and reject stale callbacks after deletion or a changed sign-in. Keep refresh credentials in encrypted HttpOnly cookies. Hide connection controls when unconfigured.
2. **Resolve a folder safely.** Extract the direct-folder path from AIT's `prepareOneDriveNotebook` in `oneDriveMigration.ts`. Resolve links and paths to canonical drive and item IDs and collect ancestors. Persist the verified binding per workspace. Recheck via the [workspace gate](../src/lib/workspaceSyncGate.ts) before transfer and commit. Reject duplicate or nested targets, including aliases across accounts. Reject a single file with guidance to select a daily folder. Leave it untouched. Direct folders must work without the migration registry.
3. **Wire the provider.** Register OneDrive in [sync state](../src/lib/syncState.ts), [provider construction](../src/lib/workspaceProviders.ts), legacy bindings, dirty tracking, workspace teardown and Settings. Adapt AIT's Graph client, daily remote, state and driver to the [daily engine](../src/lib/dailySync.ts). Reuse revision guards, backups and isolated failures. For divergent first sync without a baseline, preserve both copies and ask which to keep.
4. **Protect concurrent writes.** Follow AIT's personal and business upload paths. Verify revision conditions and create conflicts before trusting a drive. Stop writes if conditions cannot be enforced. On conflict, reread and merge with bounded retries. Detect moved or replaced files. Never silently redirect a notebook to a new folder. Use foreground, reconnect, manual and periodic reconciliation until live delivery is available.
5. **Preserve authors.** Adapt AIT's `oneDriveBlame.ts`, `oneDriveMerge.ts`, editor gutter and day controls. Preserve attribution across edits and merges. Invalid metadata must leave Markdown readable with unknown attribution. Explain display-name visibility to collaborators. Keep Dropbox and Drive serialization unchanged. Verify desktop hover, mobile touch, wrapping and keyboard behavior.

## Environment and acceptance

- Document the Microsoft app setup for personal and organizational accounts. Use the deployment's own Web callback origins ending in `/auth/onedrive/callback`. Review AIT's delegated `User.Read`, `Files.ReadWrite.All` and `offline_access` against shared-folder needs before consent. Configure `ONEDRIVE_CLIENT_ID` and `ONEDRIVE_ALLOWED_ORIGINS` per environment. Store `ONEDRIVE_CLIENT_SECRET` and `ONEDRIVE_TOKEN_ENCRYPTION_KEY` as server secrets only.
- Adapt AIT's Graph fixture, OAuth, persistence, workspace and sync audit cases. Cover personal and business drives, pagination, expired access, same-account separate folders, mixed providers, disconnect, deletion during upload and two devices editing the same day. Verify restart recovery and retained rollback copies.
- Exercise Settings while another workspace is active, then switch to All. Check the original single-workspace flow with Microsoft configuration absent. Verify real shared-folder edits in both directions before production enablement.
- If rollout fails, pause OneDrive writes and new connections, retain local edits and target state, and restore the previous compatible build. Do not clear storage or alter cloud sharing.
