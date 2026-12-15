# Browser reliability changes

Baseline local first failure on macOS WebKit. Dropbox's callback loaded while the lease still belonged to the outgoing document. The Dropbox upgrade test reported a disabled button and the sync panel identified the tab as secondary. The revised redirect waits for local saves and releases the current owner's lease after scheduling navigation. The existing upgrade flow checks that the current tab can sync and migrate the original archive. J5 and the coordinator tests independently protect a real second tab and ownership of the lease.

The geometry assertions previously embedded in `J3: import, export, malformed import, and reopen preserve actual notes` now run in `Scroll to Today stays reachable in the timeline and mobile search` in the same spec. The assertion first reached J3 with the historical return-to-today changes. The test owns launcher visibility, positioning, hit area and navigation after scrolling. It is called by the regular Playwright projects. J3 retains the export, malformed input and exact note checks after reopening. This removes the dependency between storage setup and the amount of scrollable search content. The new fixture needs enough matches to scroll past the app's threshold on both browsers.

Focused browser verification:

```sh
npm run test:e2e:built -- tests/e2e/local-journeys.spec.ts --grep 'J3: import|Scroll to Today'
npm run test:e2e:built -- tests/e2e/daily-sync-upgrade.spec.ts tests/e2e/concurrency-chat.spec.ts --grep 'Dropbox upgrade|J5:'
```
