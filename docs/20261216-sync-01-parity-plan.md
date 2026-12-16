# 01 · Verify AIT sync fixes

[Series and release checks](20261216-sync-plan.md) · [Next · OneDrive](20261216-sync-02-onedrive-plan.md)

## Goal

Establish which fixes still need work after [#108](https://github.com/diegobit/rivolo-app/pull/108). Avoid replaying the three commits from [AIT #91](https://github.com/aitechnologies-it/rivolo-app/pull/91) over workspace-specific safeguards. The audit found every shared behavior below in source and no app fix to port. See [Result](#result).

## Audit

Compare the AIT change from `3df302d` to `4cf8a0a` with current upstream behavior. Trace each case to a test and record any missing assertion or failing case. Keep OneDrive and relay cases in plans 02 and 03.

| Owner | Observable behavior to verify |
| --- | --- |
| [Daily notebook](../src/lib/cloudDailyNotebook.test.ts) | Forced downloads preserve drafts and revisions saved during the pass. Keeping device days recreates missing files. An old tombstone cannot delete a replacement. |
| [Daily engine](../src/lib/dailySync.ts) | A failed push allows unrelated clean days to download. Pending writes survive. Identical upload checkpoints avoid a second save while a merge still persists the applied revision. |
| [Provider requests](../src/lib/syncProviders.test.ts) | Dropbox rejects concurrent first creation. Small batches read directly. Large batches reconcile only requested days and directly verify missing entries. A changed migration row invalidates cached data. |
| [Drive](../src/lib/googleDrive.test.ts) | Pending verification survives restart and pagination. Ambiguous history protects later edits, waits five minutes within a session and shows the warning on manual sync. |
| [Authentication](../src/lib/syncAuth.test.ts) | Concurrent refreshes share one request per provider and workspace. Switching sign-in discards late results. A failed refresh in one slot leaves the other usable. |

1. Check [AIT #92](https://github.com/aitechnologies-it/rivolo-app/pull/92) against upstream disconnected warnings. Compare [AIT #93](https://github.com/aitechnologies-it/rivolo-app/pull/93) with [upstream #106](https://github.com/diegobit/rivolo-app/pull/106) for Dropbox account identity at exchange and refresh. Preserve upstream target revalidation and workspace deletion checks.
2. Run the focused suite below. For each gap, identify the owning test, reproduce the failure, apply the smallest fix and rerun. Use persisted SQLite state for recovery and HTTP fixtures for protocol behavior.

```sh
npm test -- cloudDailyNotebook googleDrive dropboxOAuth authWorkspaceGuard syncAuth syncProviders useAutoSyncAudit useSyncProviderActions workspaceProviders
```

3. Record case, test name, revision and result in the [ledger](20261216-sync-plan.md) or linked PR. Distinguish API request counts from elapsed time. AIT's simulated timings are reference data only.

## Exit

Close with evidence if all shared cases pass. Open a focused PR only for missing tests or fixes. Carry forward any unresolved risks explicitly before enabling OneDrive.

## Result

Audited 2026-12-16: upstream `dev` at `cbaa9a9` against AIT at `c576beb`, covering AIT #91, #92 and #93. The shared sync code matches AIT apart from OneDrive, authors, relay and upstream's workspace guards. No app code changed.

Each safeguard was broken on purpose in a scratch copy to see whether a test failed. "Added" tests cover breaks that nothing caught before. All pass on unmodified app code.

| Case | Test that detects it | Result |
| --- | --- | --- |
| Forced download keeps edits saved during downloads | `preserves new and edited days saved during a forced download` | existing |
| Forced download keeps drafts and edits saved during the listing | `keeps days typed or saved while a forced download is still listing the notebook` | added |
| Keeping device days recreates missing files | `recreates a missing cloud day when keeping this device’s days` | existing |
| Old tombstone spares a replacement | `never applies an earlier deletion to a new file at the same path` | existing |
| A deletion spares a file that replaced the synced one | `does not delete a file that replaced the synced one` | added |
| Failed push lets clean days download and keeps pending writes | `pulls an unrelated Drive notice…` covers one targeted pull. `downloads clean days after a failed push…` covers full catch-up, both providers and restart | existing + added |
| Upload checkpoint saved once, merge revision persisted | `writes a plain upload checkpoint once…` (3 IndexedDB writes for Dropbox, 4 for Drive, one more if the checkpoint is repeated) | added |
| Small batches read directly, large ones reconcile only requested days | `batches a burst…` | existing, direct-read assertion added |
| Changed migration row invalidates the cache | `rejects a changed migration target during download…` | existing |
| Dropbox rejects concurrent first creation | `protects another writer who creates the Dropbox notebook…` | existing |
| Drive check survives restart and pages, waits five minutes, protects later edits | `resumes a failed history check…`, `paces ambiguous history checks…` | existing |
| Drive reused revision, missing revision, changed account | `checks the cloud text when Drive reuses the revision`, `refuses to upload when Drive does not report…`, `does not finish an upload check with another account` | added |
| Drive warning on manual sync | `shows pending verification instead of confirming a manual upload` | existing |
| Concurrent refreshes share one request | `shares concurrent token refreshes…` | existing |
| Late refresh, refusal or account check cannot replace a new sign-in | `keeps a new sign-in when an earlier refresh %s late`, `ignores an account check for %s…` | late success existing, rest added |
| Failed refresh in one workspace leaves the other usable | `disconnects only the workspace whose refresh is refused` | added |
| AIT #92 disconnected warning | `attention`, `MobileMenu`, `syncActions` and `connectionSlots` tests, `sync-disconnected.spec.ts` in both browsers | existing |
| AIT #93 Dropbox identity | `dropboxOAuth.test.ts`. Added: a profile for another account does not relabel the sign-in | existing + added |
| Workspace deleted during Dropbox exchange | `does not persist Dropbox credentials for a workspace deleted during the exchange` | added |

### Verification

Node 24 on Linux arm64, test changes on top of `cbaa9a9`. These checks simulate provider HTTP. No live account, physical device or installed PWA was used.

| Check | Result |
| --- | --- |
| Focused suite above | 148 passed in 11 files after review expanded the command |
| `npm run lint` | passed |
| `npm test` | 1,074 passed in 112 files |
| `npm run build` | passed |
| `npm run test:e2e:built` | 59 passed, 2 skipped as mobile-only on desktop, no retries |

While the new tests were being written, two assertions in them had wrong request and write counts and were corrected. No app failure was involved.

### Carry into plan 02

- **A failed "keep this device" choice is not retried.** If the upload fails for a day with no local edits, the next ordinary pull applies the cloud version. The device version remains in a rollback backup. Reproduced on Dropbox and Drive fixtures, and the AIT engine has the same logic. Retrying blindly could overwrite newer cloud edits, so decide the behavior before OneDrive uses this engine.
- AIT's broader `oneDriveSyncAudit` cases, such as a missing notebook folder and impossible dates, should be ported with the OneDrive fixture.
- Catch-up after a failed push skips importing edits from the original single file. That guard matches AIT but has no test that fails without it.
