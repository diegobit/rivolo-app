# 03 · Live updates for daily notebooks

[Series and release checks](20261216-sync-plan.md) · [Requires OneDrive folders](20261216-sync-02-onedrive-plan.md) · [Next · Agent Access](20261216-sync-04-agent-access-plan.md)

## Goal

An edit on one device reaches another open device without waiting for the next poll. All three providers continue to sync when the relay is unavailable. The cloud file remains authoritative. Single-file notebooks keep their existing behavior.

## Implementation order

1. **Relay and authorization.** Adapt AIT's `workers/onedrive-events`, `functions/_lib/oneDriveRelay.ts`, `functions/api/onedrive/daily-events.ts` and `functions/api/sync/daily-events.ts`. Bind each Durable Object room to the provider and canonical notebook identity shared across devices. Check the requesting workspace's account and folder access before issuing a short-lived ticket or publishing. Verify file membership and expected day path. Send identifiers, revision and event kind only. Exclude note text, author names and provider credentials.
2. **Durable delivery.** Add the outbox to each workspace's [SQLite schema](../src/lib/sqliteRuntime.ts) with an upgrade path for existing databases. Write the event in the same [checkpoint transaction](../src/lib/dailySyncState.ts) as the successful upload or deletion. Acknowledge only published entries. Deduplicate retries by target, file and revision. Preserve a new flush requested during publication, including the #91 case where the publisher has already read its batch. Retry with backoff and revalidate the target before sending. Bound pending work during prolonged outages.
3. **Workspace lifecycle.** Adapt AIT's `oneDriveEvents.ts` and `workspaceRelays.ts` to [workspace lifetime](../src/lib/workspaceRuntime.ts) and [automatic sync](../src/components/app-shell/useAutoSync.ts). Subscribe independently for each eligible workspace, including in All. Respect existing tab coordination. Cancel timers and sockets on disconnect, account change or deletion. Discard stale callbacks and keep inactive workspace results out of the active editor.
4. **Reconciliation.** Coalesce changed days into targeted pulls. Reuse #91's existing batching and dirty-day guards. For Graph, estimate listing cost from year and month folders. Verify missing entries directly. Refresh inventory on invalidation, reconnect and foreground return. Preserve periodic fallback for missed events and external edits. A relay failure must never turn a completed provider write into a second upload.

## Proof and rollout

- Port AIT's event-room, provider endpoint and queued-flush tests. Add a local Pages and Worker runtime check based on `scripts/check-onedrive-events-runtime.mjs` and expose it as `npm run test:events-runtime`. Cover expired tickets, unauthorized folders, two isolated rooms, duplicate events, offline restart, publish during flush, deletion and revocation.
- With simulated provider HTTP, compare one notice, 30 days in one month and a sparse 36-month Graph notebook. Record listing, lookup and database-save counts. Confirm unrelated days stay untouched, missing entries get verified and a sparse notebook avoids an expensive listing. Checkpoint and outbox should require one durable commit together.
- Test two browser sessions with a relay outage and reconnection. Verify eventual convergence and no duplicate writes on all three providers. Check a backgrounded installed PWA on resume.
- Create separate Worker names and Durable Object namespaces for dev and production. Deploy the Worker before adding its Pages binding in each environment. Validate the existing [Pages config](../wrangler.toml) without a binding as well. If delivery fails, turn off subscriptions and publication, keep polling and preserve outstanding events for safe replay.
