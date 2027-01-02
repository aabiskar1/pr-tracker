# Testing guide and baseline

This document describes the test system and observable coverage on the branch
where this baseline was created. It does not claim coverage merely because a
feature exists or a test has a broad name.

## Current tooling and layout

Vitest `5.0.5` is the test runner. `vitest.config.ts` is the browser-free unit
configuration and uses a Node environment. `vitest.e2e.config.ts` extends it
with the packaged-browser setup used only by E2E and screenshot runs. Test
files are selected through the script filters in `package.json`.

- `tests/unit/` contains focused coverage for authentication, secure storage,
  preferences, GitHub response mapping and errors, background sessions,
  polling, alarms, and notifications.
- `tests/e2e/` contains the required deterministic Chrome journeys, split into
  authentication, popup states, preferences, refresh, and lifecycle suites.
- `tests/e2e/harness.ts` seeds the real encrypted extension-storage format and
  intercepts only GitHub API requests from the popup and MV3 service worker.
- `tests/e2e/fixtures.ts` supplies fixed tokens, timestamps, users, reviewers,
  repositories, statuses, and pull requests.
- `tests/screenshot.e2e.test.ts` populates the extension and captures light and
  dark screenshots. It remains an optional live-token visual-artifact command,
  not a behavioural oracle or part of the required E2E suite.
- `tests/e2e/setup.ts` launches Chrome with `.output/chrome-mv3-test`, discovers
  the extension ID, opens popup pages, and closes the worker-owned browser.

`npm run test:e2e` and `npm run test:headless` require no GitHub credentials or
public-network access. They build in Vite `test` mode, exercise token validation
with popup request interception, and exercise refresh/error integration by
intercepting the packaged service worker's `api.github.com` requests through
the Chrome DevTools Protocol. Normal production builds do not contain the
test-only background-state reset message handler.

The harness uses Puppeteer directly; it does not require `vitest-puppeteer`
or its separate environment/server packages.

Unit workers never load Puppeteer setup. The current unit suites use mocked
browser boundaries or pure TypeScript and therefore launch no Chrome process.
E2E workers own the browser instances they need and close them in global
teardown, including after failed tests.

## Current coverage summary

The unit suite covers the underlying decisions and transformations. The smaller
browser suite proves the packaged popup, background messaging, encryption,
storage, and UI boundaries are connected. It covers login and password
transitions, missing scope and invalid token errors, remembered sessions,
loading/empty/populated/error states, notification/filter/sort/query/theme and
hidden-state persistence, manual refresh persistence, sign-out/reset, popup
close/reopen/reload, and critical link targets.

The manual-refresh E2E coverage also verifies that one failed canonical PR
detail request preserves the encrypted cached and notification-comparison
snapshots, and that the next complete refresh recovers normally.
It also verifies, in the packaged Chrome extension with intercepted GitHub
responses, that a validated canonical detail is stored encrypted, a later
request sends `If-None-Match`, a 304 reuses it, and review/CI requests still run.
This does not exercise a live GitHub 304 or actual MV3 worker termination.

Reviewed-retention coverage exercises discovery-source union/deduplication,
approval/change-request/comment-only results, cached filtering, legacy encrypted
preferences and snapshots, reload/unlock/reset persistence, custom-query
isolation, merged/closed removal (including stale search hits), historical
notification suppression, and required reviewed-search pagination failures.
It also checks a two-page REST review history in the packaged Chrome extension,
including the final card badge, encrypted snapshot, and exact request URLs.
API semantics are mocked deterministically; GitHub's search-index freshness is
not under extension control. Browser tests run the existing filter layout
checks in both Chrome and Firefox CSS paths; separate focused Firefox runtime
tests cover grouping, Advanced CI, detail caching, progressive loading and alarms.

Behavioural fixtures contain no `Math.random()`, uncontrolled fixture time,
live GitHub data, or arbitrary test delays. Screenshot demo fixtures remain
separate and may vary because they are not regression assertions.

## Custom searches

`custom-query.unit.test.ts` covers qualifiers, exclusions, quotes and boundaries.
The API tests check raw pagination across issues and duplicate PRs, malformed
rows and search-specific 422 feedback. Manager and polling tests verify zero
requests for invalid input, preserved ownership, pending alerts and quiet checks.
Chrome's refresh journey exercises Save, Enter, accessible errors, password
unlock, editing or resetting an encrypted legacy query, empty success and
cached results after rejection. The Firefox grouping fixture also checks
legacy recovery and Reset in the toolbar popup.

## Refresh coordination and request counts

The manager tests pause network and encryption work during automatic checks,
custom saves, resets, rapid changes and session teardown. They check sharing,
throttles, concurrent preferences and publication guards. The popup tests
exercise the single save/refresh message and storage-driven selection.
The Chrome refresh journey saves a query during a paused background request.
Another journey interrupts 100 PRs on review retrieval, checks the encrypted
app data and detail cache byte for byte, verifies the badge, changes query
under cooldown and reloads the popup. It expires the stored deadline in the
fixture and verifies a complete recovery.

Notification tests cover default and custom search changes, overlapping IDs,
empty and legacy baselines, retries, superseded writes and returning to the
original search before a replacement succeeds. They check pending IDs as well
as delivery. The Chrome refresh journey switches between two intercepted
merged-PR searches and back, reloads the popup, then adds a matching PR.
It checks the encrypted comparison list and pending IDs, with no browser
notification on either switch and exactly one for the later discovery.

`tests/unit/refresh-budget.unit.test.ts` counts synthetic GETs through the
manager and real REST fetcher. One custom search returns 100 items per full
page. Each PR has one review page and one check page. The first review returns
429 while the other three initial details are held until classification.
Counts include user lookup, search and all dispatched requests. The last two
columns count new requests after classification. These are deterministic
fixture results against `eca6ab3` and the updated implementation.

|   PRs | Before | After | After detection before fix | After detection with fix |
| ----: | -----: | ----: | -------------------------: | -----------------------: |
|    20 |     62 |     8 |                         54 |                        0 |
|    40 |    122 |     8 |                        114 |                        0 |
|   100 |    302 |     8 |                        294 |                        0 |
|   250 |    754 |    10 |                        744 |                        0 |
|   500 |  1,506 |    12 |                      1,494 |                        0 |
| 1,000 |  3,011 |    17 |                      2,994 |                        0 |

The number already in flight depends on timing. These figures describe an
early limit, with no live GitHub requests or latency measurement. Successful
refreshes still request every detail and independently check reviews and CI.

## Adaptive background polling

`polling-policy.unit.test.ts` covers comparison, the three-check threshold,
older session records, clock changes and alarm alignment.
`adaptive-polling.unit.test.ts` runs the alarm handler, manager and REST
scheduler with fake time, including races, failures and deferred delivery.
The same fixture counted intercepted GETs on `0df09dd` and this branch
across 12 alarms in a quiet hour.
Each non-empty size went from 12 complete refreshes to 7, at minutes 5, 10,
15, 25, 35, 45 and 55. The count stops at three unchanged checks. The seven
refreshes each wrote one session record. The five skips did no storage, badge
or popup work. An empty search retained all 12 refreshes. Run the
`across a quiet hour` cases to repeat.

| PRs           |   0 |   1 |   5 |  10 |  20 |    40 |   100 |   250 |    500 |  1,000 |
| ------------- | --: | --: | --: | --: | --: | ----: | ----: | ----: | -----: | -----: |
| Fixed GETs    |  24 |  60 | 204 | 384 | 744 | 1,464 | 3,624 | 9,048 | 18,072 | 36,132 |
| Adaptive GETs |  24 |  35 | 119 | 224 | 434 |   854 | 2,114 | 5,278 | 10,542 | 21,077 |

Extending the fixture to 96 alarms over eight hours gave 49 checks for each
non-empty size, down from 96 with fixed polling. The original proposal
(`1f5dc1b`) made 35. The worker restart test restores the session on every
tick over the same eight hours with one PR. Chrome and Firefox tests fire
real alarms with a controlled background clock and intercepted responses.

Run the optional scheduling comparison with
`npx vitest run tests/polling-benchmark.test.ts`. It prints CSV for each
applicable combination of scenario, dashboard size and policy. The measured
custom-search budgets for 0, 1, 5 and 10 PRs are 2, 5, 17 and 32 GETs.
Larger sizes use the successful budgets below. The simulation varies one PR
at fixed cardinality and multiplies operations by these budgets. These are
projections without live traffic, network time or browser delays.

Each run starts just after a complete baseline at minute zero. Count events
through the end minute inclusive. The 24-hour case uses an uninterrupted
memory-only unlock. Other cases finish within a remembered session. Mean
discovery wait assumes a hypothetical arrival uniformly distributed over the
run, measured to the next successful check, including across the end boundary.
The maximum is the longest gap. Both are in minutes and exclude delivery time.
The ten-minute column uses the production policy. The benchmark alone models
the original proposal to wait fifteen minutes after six unchanged checks.

| Scenario                          | Fixed checks | 10 min cap | 15 min trial | GETs saved at 10 min | Mean / max wait at 10 min |
| --------------------------------- | -----------: | ---------: | -----------: | -------------------: | ------------------------: |
| Quiet, 1 h                        |           12 |          7 |            7 |               41.67% |                 4.58 / 10 |
| Quiet, 8 h                        |           96 |         49 |           35 |               48.96% |                 4.95 / 10 |
| Quiet, 24 h                       |          288 |        145 |           99 |               49.65% |                 4.98 / 10 |
| Empty, 8 h                        |           96 |         96 |           96 |                   0% |                  2.50 / 5 |
| Active or degraded, 2 h           |           24 |         24 |           24 |                   0% |                  2.50 / 5 |
| New PR after minute 105, 3 h      |           36 |         21 |           18 |               41.67% |                 4.58 / 10 |
| CI completes after minute 20, 2 h |           24 |         16 |           14 |               33.33% |                 4.17 / 10 |
| First PR after minute 60, 2 h     |           24 |         20 |           19 |               23.81% |                 3.33 / 10 |
| Manual at 52, 2 h                 |           25 |         15 |           14 |                  40% |                 4.38 / 10 |
| Popup at 47 and 52, 2 h           |           24 |         13 |           11 |               45.83% |                 4.67 / 10 |
| Rate limit, 2 h (one PR)          |           20 |         14 |           13 |               31.25% |                 6.88 / 30 |
| Repeated early limits, 2 h        |            8 |          8 |            8 |                   0% |                15.00 / 30 |
| Mixed, 8 h                        |           96 |         75 |           73 |               21.88% |                 3.59 / 10 |

Counts include user checks and failed user lookups. One scenario returns
429 from minute 60 until 85. The other limits minutes 5, 35, 65 and 95 for
25 minutes each. Both resume on expiry. Mixed activity runs through minutes
0–90, 180–240 and 330–420. Waiting for review and restoring the worker on every
tick both match the quiet eight-hour row. Schedule reads share the existing
session lookup. Each remembered refresh normally writes one small record.
Off-cycle checks and newly pending delivery can also clear the previous
record. The CSV includes these operations, skips and minutes to resume normal
checks after a change or cooldown expiry (longest delay for the mixed day).

A match just after minute 105 waits almost ten minutes for discovery and
the return to five-minute checks. An empty dashboard finds its first match
within five. Over eight quiet hours, mean discovery time is 2.50 minutes
with fixed polling, 4.95 with the ten-minute cap and 7.19 in the original
trial. The ten-minute cap limits the extra wait while still saving nearly
half the requests. The longer interval saved only two more checks on the
mixed day. Large searches can hit a cooldown before any savings. These
fixtures give no evidence about actual workload sizes.

## Cancellation and large searches

The manager cases in `progressive-loading.unit.test.ts` hold individual
GitHub responses and the last encryption guard. They cover cancellation,
replacement, late cooldowns, stale popup actions, confirmation expiry, worker
state loss and restoration. The adaptive alarm suite also grows a quiet
search past 100 results. The large request-budget cases seed approval so
they still exercise every page, worker and rate-limit guard.

Chrome's progressive-loading journeys measure time from clicking Cancel to
the first animation frame with Resume enabled, then reopen and check for
extra GETs (`CANCEL_MEASUREMENT`). Firefox's grouping suite exercises the
same controls in the actual toolbar panel with cached groups and held fetches.

With one review page and one check page per PR, the manager fixture makes
2 GETs before a warning, regardless of size. Continuing within 60 seconds
uses the ordinary request budget. Repeating discovery adds 2 GETs. A warning
and its decision each cost one encrypted preference write. Progress has no
storage writes. These synthetic workloads do not predict typical usage.

## Progressive loading

`tests/e2e/progressive-loading.e2e.test.ts` holds intercepted GitHub responses.
The 40-PR case activates a completed link by keyboard while the last CI
response is outstanding. It checks focus, loading, badge, notifications,
encrypted writes and exact final order. Other cases exercise hidden cards,
view changes, cached and empty lists, sign-out, reopen, replacement searches
and failure recovery. A two-popup case holds decryption across Full Reset
and unlocks with a different password. The original popup must never show
the new account's cards. The Firefox detail-cache suite also holds CI in the
production MV2 build. Unit tests exercise port ownership, invalidation,
out-of-order delivery, interruption and failed commits.

`tests/unit/progressive-loading.unit.test.ts` uses the refresh manager, REST
fetcher and fake 100 ms GETs. The first complete PR now reaches the port
in the same simulated tick. These timings exclude real rendering,
encryption and CPU costs.

|   PRs | GETs before and after | First batch (ms) | Finish before and after (ms) |
| ----: | --------------------: | ---------------: | ---------------------------: |
|    20 |                    62 |              400 |                        1,200 |
|    40 |                   122 |              400 |                        2,200 |
|   100 |                   302 |              400 |                        5,200 |
|   101 |                   306 |              500 |                        5,500 |
|   250 |                   754 |              600 |                       13,000 |
|   500 |                 1,506 |              800 |                       25,600 |
| 1,000 |                 3,011 |            1,300 |                       51,100 |

For the opt-in browser measurement, use Node 24 and run the following.

```sh
npm run build:e2e
npx vitest run --config vitest.e2e.config.ts tests/progressive-loading-benchmark.e2e.test.ts
```

For the baseline, use the same benchmark and `tests/e2e/{fixtures,harness}.ts`
in a separate checkout of `6b60894`. Headed Chrome 156 on Windows used real
extension storage, an empty encrypted list and intercepted responses taking
100 ms each. Each PR had one review and one check page. Slow checks took
700 ms. Times in ms run from popup navigation to the first visible, active
link and to the full list with Refresh enabled. Updates count frames with a
changed link count. Messages include start and end. Before the change each
case had zero preview messages and one update. Both versions made the same
number of requests and wrote the encrypted app data and detail cache once
each.

| Scenario                      | GETs | First before | First after | Full before | Full after | Messages | Updates |
| ----------------------------- | ---: | -----------: | ----------: | ----------: | ---------: | -------: | ------: |
| 20                            |   62 |         1578 |         555 |        1693 |       1554 |        5 |       4 |
| 40                            |  122 |         2708 |         542 |        2844 |       2683 |        8 |       6 |
| 100                           |  302 |         6135 |         550 |        6341 |       6160 |       11 |       9 |
| 250                           |  754 |        14967 |         752 |       15399 |      14873 |       18 |      17 |
| 40 default, disjoint searches |  124 |         2714 |         551 |        2842 |       2694 |        8 |       6 |
| 40 slow first CI              |  122 |         2933 |         556 |        3065 |       2908 |        9 |       8 |
| 40 slow last CI               |  122 |         3286 |         536 |        3419 |       3260 |        8 |       7 |
| 40 slow first four CI         |  122 |         3304 |        1148 |        3435 |       3293 |        8 |       6 |

The ordinary 40-PR row uses medians from five runs. First-link ranges were
2,701–2,716 and 534–553 ms. Full-refresh ranges were 2,838–2,851 and
2,671–2,701 ms. Other rows are single runs. More renders cost CPU. Chrome
reported median popup script time of 238 vs 279 ms for 40 PRs and 468 vs
811 ms for 250. Sampled JS heap at completion was 15 vs 13 MiB and 37 vs
40 MiB respectively. Heap samples depend on garbage collection and exclude
the worker. Timings are diagnostic and do not predict live GitHub latency.

## Unit versus E2E

Use unit tests for rules that can be evaluated without a real browser:

- GitHub response transformation and deduplication;
- HTTP/status/error classification;
- complete-refresh rejection for failed or unusable required PR details while
  optional review data degrade to `pending` and CI data to `unknown`;
- bounded per-PR scheduling, including barrier-controlled concurrency,
  input/result ordering, rate-limit stop-scheduling, optional degradation, and
  clean recovery after failures without timing sleeps;
- session-generation invalidation at paused `/user`, pagination, and bounded
  worker boundaries, including no queued requests or late side effects and a
  new session refreshing while the retired operation settles;
- issue-search pagination, including later-page failures, incomplete results,
  zero results, duplicate hits, and the 1,000-result API ceiling;
- GitHub rate-limit classification, deadline precedence, persisted cooldown
  restoration, active-refresh suppression, expiry, and successful recovery;
- optional limits stopping queued and dependent work, including later pages
  and combined status, retaining the latest cooldown alongside other failures,
  and committing Pending/Unknown fallbacks only with full identity coverage;
- endpoint-specific request counts, including canonical-detail reuse and
  pre-detail deduplication of matching search results;
- encrypted canonical-detail ETag cache loading and one-batch persistence,
  200/304 reconstruction, missing ETags and bodies, corrupt/versioned data,
  token/account isolation, size/count/age bounds, worker-restart reload,
  cancellation, failure and rate-limit fallback, and independent review/CI
  changes with a detail 304;
- PR filtering, text matching, and sorting;
- review and CI status reduction;
- sequential REST review-history pagination, including 0/30/100/101/250/1,000
  reviews, latest-state aggregation across pages, a ten-page request ceiling,
  later-page failures and rate limits, malformed or cyclic Links, malformed
  records, and session cancellation without extra page requests;
- refresh and notification eligibility;
- popup refresh/query completion, rejected runtime messages, cooldown/error
  completion without `DATA_UPDATED`, and loading cleanup without fixed delays;
- storage-authoritative popup reloads, semantic-only `DATA_UPDATED`, and
  serialized trailing reload coverage for distinct committed changes;
- old/new PR comparison, successful snapshot advancement despite notification
  throttling or delivery failure, durable pending-ID migration and accumulation,
  current-snapshot pruning, grouped one-time replay, hidden-PR eligibility,
  throttle/API-failure retry, and duplicate prevention;
- sign-out cleanup acknowledgement, guarded encrypted writes, notification
  cancellation, pending replay after password-only unlock, and rejected lock
  responses remaining on the authenticated popup; and
- preference/default/validation decisions.

Use E2E tests where extension integration is the behaviour under test:

- popup screen transitions and user input;
- popup/background runtime messaging;
- storage persistence across popup or extension lifecycle events;
- alarms and notifications as browser-observable effects;
- notification preference disable/discovery/re-enable replay across popup
  reopen, including one grouped browser notification and no later duplicate;
- explicit sign-out during a paused automatic background request, proving the
  popup locks before the response is released, remembered state is removed,
  no later GitHub request or browser/storage side effect occurs, and password-
  only unlock can refresh with the retained encrypted PAT;
- external-link actions; and
- packaged Chrome and Firefox startup behaviour.

Use both when a critical rule has a pure decision core and browser wiring. Unit
tests should exhaust the decision table; a smaller E2E scenario should prove
that the UI, background context, storage, and browser APIs are connected.

Shared UI primitives use component-level unit coverage for variants, semantic
classes, native disabled and accessibility attributes, slot composition, and
reduced-motion behavior. The test-build-only design-system showcase provides a
packaged-popup fixture for generated CSS, light/dark token scopes, keyboard
focus, and keyboard activation. It is not a production screen and must remain
guarded by the WXT/Vite `test` mode.

Production popup coverage also asserts computed background, foreground,
border, and placeholder colours for both root themes. It checks the search and
custom-query inputs, filter and PR-card surfaces, primary/secondary buttons,
disabled query action, and separate CI/review badges. Theme E2E coverage proves
that switching from an explicit preference to automatic follows later system
scheme changes and persists `auto`; unit coverage verifies pre-mount theme
initialisation and media-listener cleanup.

`tests/e2e/visual-compat.e2e.test.ts` uses the same encrypted PR fixture and
explicit theme preference to check original popup geometry and capture
dashboard, authentication, controlled error, and held-loading states. It also
checks the neutral PR-card rail and input/control dimensions. Set `VISUAL_REF`
when running the headed or headless E2E suite to write named PNGs and computed
style JSON under `screenshots/visual-compat/`. The checked-in baseline and
corrected screenshots aid human review; computed-style assertions, not a
pixel-diff threshold, are the automated regression guard. Keep viewport,
device scale, mock data, and reduced-motion setting identical when comparing.

## Deterministic tests and GitHub fixtures

- Freeze or inject time for age buckets, refresh throttles, notification
  throttles, and password expiry.
- Use fixed identifiers, timestamps, reviewers, and ordering in fixtures. Seeded
  data is acceptable when variation is intentional and reproducible.
- Use deferred promises or explicit barriers to control concurrency tests;
  assert which work has started before releasing capacity rather than waiting
  for arbitrary time intervals.
- Await observable state or events instead of relying on arbitrary delays where
  practical.
- Isolate browser storage for each test or explicitly document scenarios that
  intentionally share state.
- Close popup pages after each E2E scenario and detach GitHub request handlers
  after each E2E file, including failure paths.
- Before seeding a fresh E2E scenario, await the test-only background reset,
  then clear local/session storage, alarms, and visible notifications. The
  reset clears manager refresh/notification timestamps, the manual-refresh
  timestamp, and the notification module's per-key throttle. It refuses to run
  while a refresh is active rather than cancelling that work.
- Keep persistence journeys inside one scenario when they deliberately cross a
  popup close/reopen or reload boundary; scenario cleanup must not run between
  those steps.
- Assert the feature-specific control and outcome. Avoid conditional tests that
  silently pass when the target control is absent.
- Mock GitHub endpoints for normal, empty, paginated, permission, rate-limit,
  malformed-response, and server-error cases when live state is not the subject
  of the test.
- Keep sanitized GitHub response fixtures representative of the API shapes used
  by `api.ts`. Never put tokens or private repository data in fixtures.
- Reserve live GitHub calls for a separately identified integration check, with
  explicit credentials and failure expectations.
- Do not make tests depend on public repository activity, current PR contents,
  network timing, locale-specific clock output, or test execution order.

## Legacy E2E assertion migration

The former `tests/extension.e2e.test.ts` mixed state across one popup and used a
live token. Its meaningful assertions map as follows:

| Former coverage                                                                                  | Focused replacement                                                                            |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| Extension/popup loads and authentication succeeds                                                | `authentication.e2e.test.ts` initial and full setup journeys                                   |
| Injected titles, repositories, authors, avatars, reviewer overflow, draft, review, and CI states | `popup-states.e2e.test.ts` populated-state journey                                             |
| Draft filtering and title search                                                                 | `preferences.e2e.test.ts` persisted draft filter and `popup-states.e2e.test.ts` focused search |
| Sorting, custom query, theme, and hidden PR persistence                                          | `preferences.e2e.test.ts`                                                                      |
| Manual refresh                                                                                   | `refresh.e2e.test.ts`, including message-path requests and encrypted persistence               |
| Popup reload                                                                                     | `preferences.e2e.test.ts` and `lifecycle.e2e.test.ts`                                          |

The former notification test clicked the first checkbox (the Drafts filter), so
it was false coverage; the replacement targets the notification button by its
specific accessible label and proves encrypted persistence after reload.
Conditional theme/search/status checks, generic icon/element counts, the debug
target test, and assertions about the injector's own object shape were removed
because they could pass without proving the named user behaviour. Their useful
intent is covered by direct state and user-visible assertions above.

## Browser scope and remaining gaps

- Required runtime E2E runs packaged Chrome MV3 locally and in GitHub Actions.
- Firefox MV2 is build-verified and has separate focused runtime tests for
  grouping, Advanced CI, encrypted detail caching, progressive loading and alarms.
  They run separately from the required Chrome checks.
- Popup close/reopen/reload and remembered-session restoration are covered.
- Deliberately terminating/restarting the MV3 service worker is not covered;
  doing so reliably with the current harness would require fragile Chrome
  internals. Background restart/session restoration and persisted GitHub
  cooldown restoration remain protected at unit level.
- Screenshot capture is opt-in and is not run in CI. The
  [README/store workflow](screenshots.md) uses deterministic fixtures without
  credentials in Chrome and Firefox. The older promotional script still uses a
  live token.

## Regression workflow

1. Reproduce the defect with the smallest reliable case.
2. Add a failing unit test for the underlying decision whenever practical.
3. Add or update a focused E2E test if browser integration or a critical user
   journey is involved.
4. Implement the smallest fix without weakening existing assertions.
5. Run the focused test, then `npm run test:unit` and the proportionate build and
   E2E checks from `AGENTS.md`.
6. Record pre-existing failures separately from failures introduced by the
   change, and document any environment-limited check in the PR.

## CI states and filters

CI uses five internal states: `passing` (green), `failing` (red), `pending`
(yellow), `no-ci` (no badge or placeholder), and `unknown` (a neutral Unknown
badge with a tooltip explaining that CI could not be determined reliably).
Check runs take precedence; combined commit statuses are queried only when
GitHub confirms zero check runs. No CI requires successful, usable responses
confirming zero checks and zero status contexts. Inaccessible, malformed,
incomplete, or failed CI responses yield Unknown. Optional rate-limit errors
still propagate cooldowns; required refresh failures preserve the last successful
snapshot. Cancellation, discovery, and notifications are unchanged.

All five CI states have independent filters. Passing, Failing and Pending remain
in the CI row; No CI and Unknown are checkboxes in the optional Advanced dropdown.
Defaults and Reset Filters include all five. An empty CI selection intentionally
means no CI restriction and includes all five states; this remains true after
reopening the popup. The Advanced indicator reflects unchecked advanced options,
including an empty selection; it does not change that empty-selection convention.

Legacy encrypted filters with all three original states selected
(or an empty selection, which previously meant all) expand to all five; restricted
selections retain exactly their selected states. A `ciStatusVersion: 1` marker
makes migration idempotent, including when users intentionally deselect the new
states. Normalization occurs on popup load and serialized background writes,
preserving other preferences and snapshots without changing encryption. Cached
Pending values remain Pending until a successful refresh; missing legacy CI
values filter as Unknown.

Deterministic API unit tests cover empty checks/statuses, legacy status reduction,
check precedence, queued/running/waiting and failed/timed-out checks, malformed
responses, optional failures and cooldown propagation. CI filter unit tests cover
all five states and idempotent migration. `tests/e2e/ci-status.e2e.test.ts` verifies
badge absence, Unknown tooltip and neutral styling in both themes, independent
filters, encrypted legacy migration, persistence and Reset Filters. It captures
`screenshots/ci-status-light.png` and `screenshots/ci-status-dark.png` for visual
review. Existing Reviewed, theme and visual-compat suites remain regression guards.

### CI pagination regression coverage

`tests/unit/api-ci-pagination.unit.test.ts` covers 30, 31, 45, 100, 101, 145,
200, 205, 999 and 1,000 runs, plus oversized advertised totals. It verifies
request counts, later-page success/failure/timed-out/pending/cancelled results,
short/duplicate/malformed/drifting pages, invalid JSON, network errors,
contradictory Link metadata, primary/secondary rate limits, and paused fetch/JSON
boundaries with abort or session-generation invalidation. No partial set is
reduced, including when its first page already contains failure or pending.
Combined-status tests separately verify that the authoritative aggregate across
145 contexts needs one request, and that confirmed zero statuses remain No CI.
Existing browser CI tests continue to prove no badge for No CI, neutral Unknown,
all five filters, encrypted preference persistence, themes and layout.

## Hybrid metadata PoC validation

`tests/unit/hybrid-metadata.unit.test.ts` exercises bounded variable-only alias
queries, numeric ID/metadata conversion, cross-repository and reviewer/team
mapping, nested truncation and REST fallback, partial/error responses, independent
rate-limit accounting, cancellation/session invalidation, complete paired REST
outputs and reproducible request/byte measurements. It uses the current production
fetcher with an isolated tooling transport, never a live token or network.

The manual `node scripts/measure-hybrid-metadata.mjs` runner reuses PR #99's
instrumentation and records the 5/20/40/100/150-PR fixture matrix, batch-size study
and failure study. Timings use explicitly synthetic local delays. Live metadata
measurement requires BOTH `--live` and `PR_TRACKER_HYBRID_LIVE=1`, uses a credential
in memory, and writes aggregate-only artifacts. Tests never enable live mode.
See [the API decision](decisions/001-github-api-strategy.md) for the results.

### Hybrid compatibility follow-up

`hybrid-compatibility.unit.test.ts` adds strict global PR/author identity,
REST issue-versus-PR numeric ID distinction, exact avatar preservation, stale,
missing and conflicting discovery observations, null/bot authors, reviewer actor
and raw-versus-consumed comparisons, canonical head/repository/state differences,
and public-open runner privacy checks. The original diagnostic regression also
asserts author correction while retaining reviewer and fallback differences.
These tests use fixtures and require no credentials.

The existing opt-in runner accepts `--live --open` and `--live --diagnose --open`.
Discovery author evidence stays in memory, and results expose separate raw,
consumed-field and canonical comparisons plus sanitized fallback categories.
See the [original trial methodology](https://github.com/aabiskar1/pr-tracker/blob/5a8dc636b38d177fd564f1211e0db8a8137a7f85/docs/hybrid-metadata-compatibility.md)
for the comparison rules and limitations.

The CI E2E scenarios cover Advanced open/close, keyboard focus and Space toggles,
Escape/outside/Tab dismissal, independent main/advanced filters, encrypted state
across popup reopening, empty-selection behavior, reset, light/dark screenshots,
and viewport-bound positioning and dismissal on resize/scroll. The dashboard
retains its existing fixed-width layout; narrow viewport tests constrain the
dropdown itself without changing that established application layout.

The focused Firefox regression loads the Firefox MV2 build as a temporary
extension and opens its actual toolbar popup. It verifies that a same-size
panel resize leaves the React-controlled Card visible, focused and within the
viewport. It also checks checkbox interaction, Escape focus restoration and
outside-click dismissal. Run it with the Firefox command in
`docs/development.md`; it requires a visible Firefox session and is separate
from the Chrome E2E suite.

## Repository grouping coverage

`pr-grouping.unit.test.tsx` covers canonical and legacy identity, malformed URLs,
owner collisions, casing, timestamp validity, complete/incomplete ordering,
deterministic ties, matching counts, input-order preservation and collapsed/search
markup, View labels, exact native title tooltips and canonical/legacy repository
descriptions without changing visible badge text. Unavailable identities do not
gain invented tooltip identities. Grouping preference cases cover legacy defaults,
invalid values, deduplication and bounded retention. Existing hook sort tests remain the source
of truth for the four sort meanings; grouping retains their resulting order.

`app-data-store.unit.test.ts` exercises validated mode/batch operations,
independent queued changes, absent repository retention, no-op writes and storage
failure/recovery. Hook tests cover saved preference hydration, ordered rapid
actions, rejection rollback and search-time no-write behaviour. The existing
session/reset tests continue to guard account cleanup and queued write draining.
`detail-cache.unit.test.ts` verifies target rather than fork identity, valid
activity fields on mapped 200 responses, encrypted reduced projections and 304
revalidation, version-1 invalidation, no extra GET and continued review/CI calls.

`tests/e2e/grouping.e2e.test.ts` exercises the production popup with deterministic
GitHub fixtures and real encrypted storage:

- All PRs defaults, independent collapse, counts, bulk actions, filter interaction,
  hiding and focus recovery when the last PR in a group disappears;
- mode switching, search revealing a saved collapsed repository without any
  encrypted preference write, search-disabled controls and clear restoration;
- popup close/reopen, sign-out/unlock, Full Reset and a complete Chrome browser
  close/relaunch with the same isolated profile followed by password unlock;
- mapped identity/activity in encrypted snapshots after 200 and 304 responses;
- maximum-length repository/owner names in the real Chrome action panel in both
  themes, wrapping, keyboard activation and visible focus, count/selector placement,
  compact secondary bulk actions, header background/borders, exact native tooltips
  and the focused card link's accessible repository description; and
- 5/2, 40/8, 100/20, 200/30 and 100/1 PR/repository fixtures, retaining every card,
  followed by bulk collapse, expansion and a search for one PR.

The restart journey uses a task-owned temporary profile and mocked worker fetches,
not real GitHub traffic. Its cleanup checks the resolved path before removing the
profile. Existing journeys still cover None-mode filters, sorting, notification
delivery, auth, hidden-state persistence and visual styles. Dashboard selectors
now target h1; authentication/dialog headings remain h2. Existing CI filter tests
wait for storage-driven UI reload before checking the reset indicator.

Focused Firefox runtime coverage is separate from Chrome CI and more than a
build check. `tests/firefox/grouping.firefox.test.ts` loads MV2, opens the actual
toolbar panel, separates same-named repositories under different owners, checks
both themes, long titles, maximum-length identity wrapping, toolbar geometry,
native tooltips and accessible descriptions, saves collapse, reopens and verifies
temporary search expansion and restoration. It uses the existing privileged frame-script pattern from the
Advanced CI test and a local fixture bridge for background requests. The bridge
page stays alive while panels close. Run all three focused Firefox regressions:

```sh
npm run build:firefox
npx vitest run --config vitest.config.ts tests/firefox/grouping.firefox.test.ts tests/firefox/advanced-ci.firefox.test.ts tests/firefox/detail-cache.firefox.test.ts
```

They need installed Firefox and a visible desktop, with `FIREFOX_PATH` for a
non-default executable. They do not require a token. Firefox grouping/reopen is
runtime-tested; full browser restart is covered in Chrome, not Firefox.

### Large-list measurements

The grouping E2E matrix logs `GROUPING_MEASUREMENT` with browser version, headed
versus headless mode, rendered element counts and automation wall times for mode
selection, collapse, expansion and search. `browserFrameMs` measures the interval
from a button click to the second animation frame, including React work and
layout; it is not an isolated React CPU profile or a frame-rate guarantee.
Wall times also include Puppeteer transport, selector polling, encryption/reloads
and multiple typed search characters. Do not compare them directly with INP.

Initial local headed Chrome 156.0.8078.47 measurements under Node 24.20.0:

| PRs / repositories | Expanded elements | Collapsed elements | Collapse to second frame | Expand to second frame |
| ------------------ | ----------------: | -----------------: | -----------------------: | ---------------------: |
| 5 / 2              |               220 |                 16 |                   7.7 ms |                31.6 ms |
| 40 / 8             |             1,690 |                 64 |                   8.7 ms |                90.4 ms |
| 100 / 20           |             4,225 |                160 |                  18.4 ms |               252.5 ms |
| 200 / 30           |             8,350 |                240 |                  26.4 ms |               352.1 ms |
| 100 / 1            |             4,035 |                  8 |                  11.3 ms |               219.1 ms |

These are single local samples with mixed detailed cards, long titles and
reviewer avatars, not a before/after speedup or representative hardware survey.
Concurrent full-suite runs vary. The largest case shows a noticeable bulk-expand
cost; 100 PRs in one expanded group still requires long scrolling. All cards
remain accessible. Collapse avoids mounting most DOM, but offers no rendering
saving when everything is expanded. Virtualisation, compact cards, pagination and
content-visibility were not introduced. Further optimisation should start with
repeatable profiling of rerenders/layout on representative hardware, preserving
variable-height cards and keyboard focus.

Screen-reader usability and high-zoom behaviour still warrant manual review;
native semantics, DOM assertions and focus tests do not establish a complete
assistive-technology audit. Grouping screenshots are captured to the system temp
directory, leaving the existing screenshot baselines unchanged.
