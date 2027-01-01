# Current architecture

This document records the architecture that exists today. It is a baseline for
future work, not a proposal to redesign the extension.

## System overview

PR Tracker is a client-only WXT browser extension. A React popup provides the
user interface, and a background context polls GitHub, persists encrypted data,
updates the toolbar badge, and creates desktop notifications. All durable state
is held in browser extension storage; GitHub is the only remote application
service used at runtime. There is no PR Tracker backend.

WXT produces a Chrome Manifest V3 build and a Firefox Manifest V2 build from the
same source. `wxt.config.ts` declares storage, notifications, and alarms
permissions plus access to `https://api.github.com/*`.

## Extension entrypoints

`entrypoints/popup/main.tsx` is a thin popup bootstrap: it loads popup styling
and mounts `src/App.tsx` under React `StrictMode`.

`entrypoints/background.ts` registers the WXT background context. It currently
does more than bootstrap wiring: it restores remembered-password state,
registers install and runtime-message listeners, creates alarms, updates the
initial badge colour, and handles authentication/session and first-run
notification messages.

Desired direction: keep both entrypoints focused on lifecycle and message
wiring. Move reusable decisions into typed, independently testable modules when
a scoped change justifies doing so. This is not a mandate to refactor the
background entrypoint opportunistically.

## Popup and UI layer

`src/App.tsx` selects the loading, token login, password setup, password entry,
or authenticated dashboard screen. It composes three stateful hooks:

- `useAuth` determines authentication state, validates the GitHub token and its
  `repo` scope, coordinates encryption setup, and exchanges runtime messages
  with the background context.
- `usePullRequests` reads encrypted PR data and preferences, listens for runtime
  messages and storage changes, filters and sorts PRs, persists settings, hides
  or unhides PRs, and requests refreshes.
- `useTheme` loads, applies, and persists the light/dark/automatic theme.

Components under `src/components/` render the authentication screens,
dashboard controls, filters, empty state, and PR cards. PR links open GitHub in
a new tab. `src/utils/dateUtils.ts` supplies age colouring, while relative-time
formatting currently remains inside `PullRequestList.tsx`.

### UI design system and theme architecture

New shared UI is built from source-owned shadcn/ui-style primitives under
`src/components/ui/`. `components.json` configures the shadcn CLI for the
existing WXT/Tailwind v4 application; it uses the repository's `@/*` alias and
the popup stylesheet rather than introducing a separate Vite application.
Generic primitives must remain independent of GitHub models, extension APIs,
and popup orchestration.

`src/styles/tokens.css` is the authoritative source for new semantic tokens.
It defines light and dark values for surfaces, text, actions, borders, focus,
destructive actions, radii, compact typography/spacing, and separate CI and
review statuses. Tailwind exposes those values through `@theme inline`, so new
code should prefer classes such as `bg-card`, `text-foreground`, and
`border-border` over palette-specific utilities. CI and review state remain
separate concepts even when they share a visual colour.

The original production appearance also has popup-scoped semantic values in
that same file (`--popup-*`). They preserve its compact white/charcoal surfaces,
purple/green primary actions, solid CI/review labels, neutral card rails, and
coloured age text without changing generic primitive defaults. The production
compatibility selectors in `src/theme.css` are limited to `.screen-prlist` and
`.screen-auth`; they do not apply to the test-only shared component showcase.
The dark search and custom-query fields intentionally use the original
card-coloured surface, not the newer darker input token.

Production text/password/search inputs, ordinary action buttons, CI/review
badges, filter surfaces, PR card surfaces, authentication surfaces, and the
full-reset dialog now compose those primitives and semantic utilities. Native
selects and checkboxes retain their platform semantics while using token-backed
classes. Review and CI badges deliberately use separate variants and data.

`src/theme.css` is a transition layer for the purpose-built notification
switch, shared error banner, root/link defaults, and narrowly scoped original
popup treatment. The former
duplicate colour variables, palette badge classes, broad element overrides,
and unused starter selectors were removed after their consumers migrated.
`entrypoints/popup/style.css` still owns compact spacing and Chrome/Firefox
popup sizing. Its zero-specificity `:where(:not([data-slot]))` compatibility
guards remain so those rules cannot leak into shared primitives. These sizing
and density rules remain legacy because changing them requires dedicated
cross-browser visual validation.

The existing `theme-preference` storage key and `light`, `dark`, and `auto`
values remain unchanged. Popup bootstrap resolves and applies that preference
before React mounts, then `useTheme` owns subsequent selection changes. The
resolved light or dark theme is applied only as `data-theme` on the root
element. In automatic mode, a media-query listener updates the resolved theme
when the operating-system preference changes; selecting automatic after mount
also installs that listener. No provider or second persistence path exists.

Current boundary note: filtering, sorting, search, preference persistence, and
browser messaging are combined in `usePullRequests`. Token validation also
fetches GitHub directly from `useAuth`. Pure domain decisions should gradually
move to framework-independent functions when those areas are changed, but this
document does not prescribe an unscoped rewrite.

Manual refresh, save and reset each use one `CHECK_PRS` message. An omitted
query follows the latest selection, a valid string saves a custom query
and `null` restores the default searches. The response settles the request
even on failure or cooldown. An edit made while a saved selection decrypts
stays in the query input. Encrypted storage changes drive reloads. A
preference change can trigger one before a successful snapshot arrives.
`DATA_UPDATED` does not trigger an extra read. Popup
loads are serialized locally, with at most one trailing pass when another
committed storage change arrives during an active decrypt, so later states are
not lost and decrypt work never runs in parallel.

The popup and refresh manager share a local check for a positive, standalone
`is:pr` or `type:pr`, excluding quoted text and rejecting positive issue
qualifiers. An invalid selection returns `invalid-query` before taking refresh
ownership. Implicit checks validate the decrypted preference before starting
a preview or fetching the user. A legacy invalid query stays encrypted and
editable across sessions. It cannot advance the snapshot, notification
baseline or quiet count. GitHub checks the remaining syntax. A custom search
HTTP 422 gives popup guidance without sending a desktop notification.

### Progress and completed cards during a refresh

Once the popup has decrypted preferences and hidden IDs, an authenticated
dashboard subscribes to a named runtime port for progress. Only empty saved
lists receive temporary cards.
The background checks the extension ID, top-level popup URL and unlocked
session. Unlock and restore responses include a random in-memory port name.
It expires with the session so an old popup finishing hydration after Full
Reset cannot subscribe to the next account. A populated list stays in place
through refresh, even if local filters hide every card or the selection
has changed.

After discovery, the same four workers deliver validated PRs in completion
order with their discovery sources, reviews and CI (including the usual
optional fallbacks). The background keeps references to those cards until
the refresh settles. A reopened popup can catch up without a new fetch.
The first eligible card goes straight to the popup. Later messages carry
only new IDs and their cards, batched for 250 ms, or one second beyond 40
cards to limit layout work. No timer runs without a listener.

Each stream identifies the refresh and query. The start message restores the
latest stage for late subscribers. Progress shares the card batching timer
and carries a sequence number. Discovery counts raw search rows. Loading
counts distinct successful PR IDs against the deduplicated URL worklist,
including optional review and CI fallbacks. Failed details do not advance it.
The visible count still follows the dashboard filters. Finishing starts before
the encrypted commit.

The popup checks the revision
and batch offset, applies the usual visibility, sorting and grouping rules,
and labels partial counts. Until a card matches, skeletons remain visible.
Hiding a preview saves the user's ID preference through the usual mutation
queue. It adds no PR to either encrypted list. Other preference writes do
not complete the refresh.

Only a complete encrypted commit advances the notification baseline, pending
IDs, saved query ownership and Checked time. Badge, cache and notification
delivery still follow that commit. The popup keeps previews visible while
the final list decrypts, then uses the committed order. Failure, interruption,
supersession or port loss drops the preview. Locking or replacing a session
disconnects all its ports. Closing a popup leaves polling alone. A worker
restart loses in-memory progress and the popup can still read the next
complete snapshot through the storage listener.

## Repository grouping in the popup

Dashboard places a results row below local search, with the matching PR count on
the left and the labelled View select on the right. All PRs (`none`) remains
the default and renders the original PullRequestList. By repository (`repository`)
derives groups from the existing filtered, sorted and search-matched array through
`src/utils/prGrouping.ts`. Group construction retains card order within each
repository; it does not change filtering, search terms or the meaning of the sort
options. Counts include every matching PR, even when a group is collapsed. Only
total PR counts are shown; there is no attention classification.

`GroupingControls` supplies mode and matching-set bulk actions on a compact
secondary row in repository mode. The matching repository count appears alongside
the PR count.
`RepositoryGroupedList` uses native buttons inside h2 headings, with
`aria-expanded` and stable panel IDs. The dashboard title is h1 and existing card
titles remain h3. Collapsed panels do not mount their card subtrees. There is one
document scroll area, no pagination, and no new disclosure library or animation.
Focus stays on disclosure buttons; if a focused card is removed, focus returns to
the surviving header or View control. Long identities wrap in both themes, with
subtle background and border styling separating each heading.

Native title attributes expose exact PR titles and full repository identities on
card badges and group headings. Badge identities use the same canonical/validated
legacy fallback as grouping, without changing the short visible badge text. The
full identity is also the card link's accessible description; titles and grouped
identities remain in the visible heading text, so hover is not their only route.
Unavailable identities receive no invented owner or full-identity tooltip.

The canonical mapper retains validated `base.repo.full_name` as optional
`repository.full_name`, preserving display casing. Comparison/preference keys are
lowercase full identities. Legacy snapshots fall back to validated HTTPS GitHub
PR URLs. Malformed identities get separate per-PR “Repository unavailable” groups;
those groups can collapse locally but are not saved as real repository names.
Renames/transfers are new identities and start expanded.

The mapper also retains valid canonical PR `updated_at`. Groups with a valid
timestamp on every matching PR come first, ordered by their maximum timestamp,
then lexical full identity. Groups with any missing/invalid timestamp follow in
alphabetical key order, even if other PRs in the group have timestamps. Neither
creation time, cache write time nor AppData freshness substitutes for activity.
This timestamp describes GitHub's PR last update, not every review or CI event.

The reduced encrypted conditional-detail projection preserves both new fields.
Cache version 2 discards version-1 projections. The next ordinary detail GET is
unconditional and rebuilds the cache; mode changes add no requests or refreshes.
Mapped 200 and revalidated 304 responses retain the same optional fields in
encrypted AppData. Legacy/malformed optional fields remain missing and use the
documented fallback. Review/CI fetching, ETags, required-detail failures,
cooldowns, cancellation and last-known-good snapshots retain their existing rules.

Optional `AppPreferences.grouping` contains `mode: 'none' | 'repository'` and
`collapsedRepositories: string[]`. The shared grouping normaliser defaults missing
or invalid mode to None and discards malformed collapse entries, normalising and
deduplicating valid full identities. Only collapsed names are saved, so newly
discovered repositories start expanded. Switching mode preserves those choices.
Reset Filters leaves grouping alone. Sign-out retains it encrypted for unlock;
Full Reset removes it with AppData. Browser restart reloads the same encrypted
preference after authentication. The supported different-account path remains
Full Reset; this does not introduce account switching or change token isolation.

Preference actions use strict `set-grouping-mode` and
`set-repositories-collapsed` runtime mutations. The latter sets an explicit state
for a batch, rather than replacing a stale complete preference object. The
background's existing app-data queue applies each operation to the latest data
and skips no-op encrypted writes. Grouping handlers maintain an ordered optimistic
queue in the popup, reconcile accepted operations, and restore saved state with a
visible error on rejection. Storage reloads that predate pending actions cannot
overwrite them; the final action requests an authoritative reload. Pending popup
actions are retired when the authentication session changes.

Stored collapse choices and bulk messages are capped at 3,000 identities, matching
the combined current default discovery ceiling. At that bound, a bulk collapse
prioritises its matching repositories over the oldest absent choices. Repeated
collapse of an already collapsed name is otherwise a no-op. Temporary absence through filters, search or
custom queries does not prune saved names. No cleanup job or plaintext storage
key is added.

A non-empty local search derives all matching groups as expanded. Disclosure and
bulk collapse controls explain that clearing search restores saved choices; they
cannot change preferences during search. Search still matches title and short
repository name only, including its existing whitespace handling. Groups with no
matching PRs disappear. Browser Find-in-page cannot find unmounted cards; local
search operates on the full matching dataset and is the supported search route.

## Background and service-worker layer

The background context is split across `entrypoints/background.ts` and
`src/background/`:

- `alarms.ts` handles the five-minute alarm and independent 12-hour password
  expiry. `pollingPolicy.ts` decides when to fetch and `pollingSchedule.ts`
  manages the small session record.
- `prManager.ts` coordinates refresh throttling, token decryption, current-user
  lookup, PR fetching, badge updates, encrypted persistence, popup update/error
  messages, hidden-PR restoration, and new-PR notification decisions.
- `api.ts` queries GitHub and maps results into the shared `PullRequest` model.
  It also classifies HTTP errors and currently sends UI messages through a
  notification callback and `browser.runtime`.
- `githubRequests.ts` coordinates dispatch and observes rate limits across
  the refresh. `githubRateLimit.ts` persists the current cooldown separately
  from encrypted application data.
- `notifications.ts` reads the encrypted notification preference, throttles
  repeated notifications in memory, creates browser notifications, and handles
  the Chrome/Firefox badge API difference.
- `state.ts` holds process-local session password, lock/generation state, and
  refresh/notification throttle state plus timing constants.

The background process may be stopped and recreated by the browser. Session
password state is therefore restored from `browser.storage.session` when the
background context starts. Remembered sessions also restore the last successful
check for popup freshness. The four-second manual throttle and notification
throttle remain in memory.

An explicit sign-out is a session lock, not account deletion. The background
increments a session generation and aborts the generation's active refresh
before clearing its in-memory password. Each refresh captures its starting generation. Each job has its own
`AbortController`. Replacement, cancellation and session teardown abort the
retiring job. A replacement always starts with a fresh signal. A refresh whose generation is no longer
current cannot dispatch another GitHub request, report an API error, update the
badge, write current or comparison PR state, persist its cooldown result,
notify the popup, or create a notification. Its detached in-flight bookkeeping
also cannot clear or be reused by a newly unlocked session. Sign-out awaits
remembered-session removal, refresh/expiry alarm cleanup, and any app-data
mutation already submitted before it acknowledges success. The encrypted PAT,
encrypted application data, and preferences remain available for the next
password-based unlock.

### Query changes during a refresh

Popup and alarm requests for the same search share one operation. A different
selection immediately takes ownership of the refresh. The background saves it
through the encrypted mutation queue, then waits for previously dispatched
requests and their cooldown writes before starting network work. Only the latest
selection can start further requests or publish results. The same guard protects
snapshot encryption, badge updates, cache writes, popup messages and notifications.
Rapid changes can therefore skip an intermediate search. A change bypasses the
four-second manual and five-minute automatic throttles. The persisted GitHub
cooldown still applies.

While the selection differs from the last complete snapshot, encrypted AppData
records its previous `snapshotQuery` (null for the default dashboard). The popup
labels retained results and suppresses the Checked time. Pending notification
replay waits. Returning to the original selection or committing a complete
snapshot removes the marker. Older data without it is assumed to match the saved
preference. A failed preference write leaves the saved selection unchanged.

### Cancellation and expensive searches

Cancel carries the unlocked session's random port name and the stream ID.
A stale or repeated request cannot cancel a replacement. The manager revokes
ownership, ends the preview and releases waiting popup calls immediately.
New network work waits for dispatched requests, including late cooldowns.
The final guard after encryption marks the start of the browser storage write.
From that point Cancel is too late. Until then cancellation prevents publication
of cards, comparison state, pending IDs and the success time. Reset can replace
a running search through the same selection queue.

For an unapproved custom search, a valid first page reporting more than 100
matches ends the job before pagination or enrichment. The encrypted account
preferences carry a single `searchHold` with a random decision ID and the
reported count. Cancel replaces it with a pause (a fresh ID without a count).
Cancelling an active custom refresh also saves a pause. The default dashboard
has no hold. Automatic checks respect both states without GitHub requests,
notifications or quiet-count advances. No message waits for user input.

Continue consumes the ID in the app-data queue and sets
`largeSearchAccepted`. Resume clears a pause and discovers again. Editing
the query beyond surrounding whitespace or choosing Reset clears both fields.
A small search that grows still needs approval. A single first page and user
identity can be reused for 60 seconds in the same unlocked session. After
expiry or worker loss, Continue repeats the user lookup and first page.
Reopening restores a pending decision or pause from encrypted preferences.
A worker restart drops active progress and previews. An interrupted job has
no partial snapshot to resume.

## GitHub API and data access

The extension authenticates with a user-supplied GitHub token. The popup first
calls `GET /user` to validate the token and checks the `x-oauth-scopes` response
header for `repo`. Background refreshes call `/user` again, then either:

- run separate GitHub issue searches for open PRs authored by the user and open
  PRs requesting that user's review, and open PRs previously reviewed by that
  user (`reviewed-by:USERNAME`); or
- run the saved custom issue-search query.

Default refreshes always fetch all three searches, even with Reviewed unchecked.
The union records each PR's matching `discoverySources` (`authored`,
`review-requested`, `reviewed`) by canonical API URL before deduplication and
detail fan-out. These internal sources are independent of aggregate
`review_status`. The popup excludes only reviewed-only PRs when `showReviewed`
is false, allowing immediate cached filtering. Missing metadata in older
snapshots remains visible conservatively; custom query results omit sources
and bypass this filter. Canonical closed details are excluded from default
results even if search indexing lags; custom queries retain closed results.

GitHub documents [reviewed-by as review history](https://github.blog/news-insights/product-news/filter-pull-request-reviews-and-review-requests/)
and [COMMENT as a submitted review action](https://docs.github.com/en/rest/pulls/reviews).
Submitted comment-only reviews qualify, as do approvals and change requests,
independently of later commits or reviews. A read-only GitHub API spot check
confirmed `reviewed-by:mislav repo:cli/cli` returned
[cli/cli#7424](https://github.com/cli/cli/pull/7424), whose only review by that
user was `COMMENTED` on a commit preceding the current head.
Conversation comments and unsubmitted reviews are not treated as reviews.
Search indexing delay and the existing 1,000-result ceiling per query still apply.

`showReviewed` defaults to true for new users, missing legacy filter fields,
and Reset Filters. It uses the existing encrypted preference/mutation boundary;
normalization adds only the missing field and preserves other preferences.

Each issue-search query is fetched sequentially in 100-result pages before any
per-PR requests begin. Pagination stops when the first page's `total_count` has
been collected or at GitHub's documented 1,000-result search ceiling (10
pages). An HTTP, network, invalid-JSON, malformed-response, or
`incomplete_results` failure on any page fails the complete refresh rather than
persisting a truncated result set.

Pagination counts raw rows, including duplicates and ordinary issues.
[GitHub issue search](https://docs.github.com/en/rest/search/search#search-issues-and-pull-requests)
uses issue API URLs for PRs too. Without a `pull_request` field we require
a numeric ID and matching issue number, API URL and `/issues/` browser URL
to skip a row. Ambiguous rows and invalid PR detail URLs fail the refresh.
A complete result with zero PRs commits an empty notification baseline.

The collected search results are deduplicated by canonical PR API URL before
per-PR requests begin. A reusable promise pool runs at most four per-PR work
units concurrently. This conservative product-level bound keeps several PRs
moving for responsive refreshes while avoiding unnecessary GitHub pressure; it
is intentionally independent of GitHub's changeable secondary-limit ceilings.
For every unique result, a work unit fetches and validates the full PR detail
response first, then reuses its repository URL and head SHA while fetching
reviews and check runs in parallel. If there are no check runs, it falls back
to the combined commit status. Bounding work units changes scheduling, not the
successful request count: the canonical detail endpoint is still called once
per unique PR rather than again during CI resolution. The canonical PR detail
response and the identity fields needed to construct a PR card are required:
if any such request fails or is unusable, optional requests for that PR do not
begin, the fetch returns an explicit failure, and the background manager
preserves the last known good snapshot. Review, check-run, and combined status
data remain optional: review errors degrade to `pending`, while CI errors degrade
to `unknown`. When an optional failure is a
recognized rate limit, the work unit also retains its structured cooldown
metadata; ordinary optional failures retain no cooldown.

Only canonical details use the [encrypted ETag cache](decisions/002-incremental-refresh.md). After
`/user` succeeds, `prManager.ts` opens one account/token-scoped encrypted cache
for the accepted refresh. A work unit still sends its detail GET; an eligible
entry adds `If-None-Match`. A 304 reconstructs the exact cached response and
runs the same required-detail mapping again, while a validated 200 stages a
new ETag/minimal validated projection. Missing cache bodies, invalid 304s and HTTP errors retain the
required-failure path; no stale fallback is used. Reviews and CI remain fresh
and independent, and neither discovery nor the four-work-unit limit changes.
Only a completed refresh with a successful encrypted PR snapshot commits the
staged cache once. Cache write failures do not undo a successful snapshot.

Review status uses the REST pull-request reviews endpoint with `per_page=100`.
Pages are fetched sequentially only while GitHub supplies a validated `next`
Link for the same endpoint, origin, page sequence, and page size. A full final
page, including an exact multiple of 100, needs no empty terminal request.
The per-PR ceiling is ten pages (1,000 reviews), matching the existing
check-run page budget. A next Link beyond that ceiling, invalid pagination,
malformed review data, or any page failure leaves the optional review status
`pending` rather than classifying partial history. Recognized later-page rate
limits still supply the existing cooldown metadata. The normal case of fewer
than 100 reviews costs one review request; 101–200 cost two, and 201–300 cost
three. This adds requests only for unusually review-heavy PRs, with no retry
or concurrent review-page fan-out. Session validity is checked before and
after every page fetch and parse, before aggregation, and before a later page;
invalidation stops requests and cannot publish a partial status.

The reducer retains the latest returned state per reviewer in REST page order.
`CHANGES_REQUESTED` outranks `APPROVED` across reviewers; `COMMENTED`,
`DISMISSED`, and `PENDING` replace that same reviewer's prior state but do not
themselves imply approval or changes requested. This preserves the existing
product rule rather than redefining ambiguous unsubmitted or dismissed
review semantics. Review-request discovery and conversation comments remain
separate from submitted review-history status.

### Rate limits and complete results

`githubRequests.ts` checks one stop flag immediately before each GitHub GET,
including user lookup, every page of all searches, reviews and checks, details
and combined status. A 429 or an exhausted 403 stops scheduling immediately.
The existing classifier also recognises limits from the response body.
An ordinary permission denial does not stop the pool. Dispatched requests
settle, so concurrent errors can still extend the cooldown. No worker can
dispatch a dependent request after detection.

The manager persists the latest deadline for the session, even when the query
has been superseded or another request failed. A valid Retry-After takes
precedence over an exhausted budget's reset timestamp. A recognised limit with
neither gets a one-minute fallback, including primary limits. The next manual
request explains an active cooldown and automatic checks stay silent. After
expiry the next eligible check starts normally. There is no sleeping worker,
retry loop or automatic continuation.

The fetcher only returns PRs on success. Discovery must finish and every
deduplicated search item must have a validated canonical detail. This check
precedes closed-state filtering and deduplication by numeric ID.

- If all required details arrived, optional limits can still produce a complete
  result with Pending reviews or Unknown CI. The cooldown still applies.
- Missing or unstarted required work under a limit returns `interrupted`.
  Ordinary required failures return `failure`. Both report one error and leave
  snapshots, pending IDs, hidden state, successful time, badge and cache intact.
  A complete search with zero results still clears the list.
- Invalidated sessions and superseded requests use the existing cancellation
  exception and settle silently. Sign-out, expiry and Full Reset invalidate
  the session itself, preventing late cooldown commits too.

A local debug summary records endpoint counts, observed remaining core/search
budgets, completed and unstarted PRs, duration, outcome and cooldown class.
It contains no query, URL, PR content or credentials and adds no telemetry,
storage or API calls.

Current boundary note: transport, response interpretation, transformation,
error notification, and browser messaging are not fully separated. Preserve
the behaviour, but prefer pure transformation/error-classification functions
and injectable transport or side-effect boundaries in future scoped work.

## Storage and settings

`src/services/secureStorage.ts` is the main browser-storage boundary. It uses
the Web Crypto API with password-derived AES-GCM keys. `browser.storage.local`
contains the encrypted GitHub token, encryption metadata/test vector, encrypted
application data, and separately encrypted hidden PR IDs. The application data
contains current and previous PR snapshots, pending new-PR notification IDs,
plus preferences such as filters, sort order, custom query, and notification
enablement. Pending IDs remain inside the encrypted application-data envelope;
older records without that field normalize it to an empty list.

The canonical-detail cache is a separate AES-GCM-encrypted local-storage
envelope, not part of the application snapshot. `detailCache.ts` validates a
versioned, bounded entry set after one decrypt per refresh; the cipher reuses
the existing password-derived key and salt with a fresh IV per write. Account
login and token are hashed into a scope identifier stored only inside the
encrypted envelope. Entries key the exact GitHub API detail URL and Accept
representation, and expire after 24 hours. At most 100 entries, 64 KiB per
detail body and 1 MiB total detail bodies are retained; oldest updated entries
are evicted first. The encrypted base64 payload is separately capped at 1.6M
characters on load. Invalid, unsupported or oversized data is discarded
without affecting ordinary fetching. The cache's write queue is separate from
app-data mutations because it owns separate keys; sign-out and Full Reset wait
for both queues, then remove cache storage. Replacing the token clears cache
storage; a token/account scope mismatch also prevents reuse. Worker/browser
restarts reload the same encrypted envelope, never a module-global cache.

The non-sensitive GitHub cooldown metadata is also stored in
`browser.storage.local` under its own key. It is deliberately outside the
encrypted PR snapshot so it can gate network work before token decryption and
survive background service-worker recreation.

Encrypted application-data writes are owned by the background context. Popup
preference and hidden-state actions send validated, operation-specific messages
to the background rather than writing a previously decrypted whole object.
`src/background/appDataStore.ts` serializes those mutations with refresh writes,
decrypts the latest persisted value for each queued operation, applies only the
owned fields, and re-encrypts the result. This single-writer boundary is needed
because popup and background modules execute in separate JavaScript contexts;
a module-local popup mutex would not coordinate with the service worker.
Refresh-owned mutations carry a generation-validity guard that runs before
decrypting, after mutation work, and immediately before the encrypted storage
commit. Session cleanup can await the mutation queue, preventing an old
session's submitted write from completing after sign-out acknowledgement.

The user's encryption password is not persistently stored. When the user opts
to remember it, the password and flag are held in `browser.storage.session` and
cleared by a 12-hour alarm. The theme and the first-run notification flag are
plain local preferences. `storageSchemas.ts` uses Zod to validate selected
stored values before use.

Current boundary note: UI hooks still read encrypted application data directly
to render the popup. Keep writes routed through the background mutation owner,
keep storage access consolidated in services, and avoid spreading raw storage
keys or browser calls further.

## Alarms, polling, and notifications

A single repeating alarm wakes every five minutes. The listener waits for
session restoration and checks eligibility before entering the refresh manager.
A skip starts no preview, network work or snapshot update. Deadlines use the
scheduled tick, with five seconds of tolerance for jitter. A delayed wake
starts a fresh interval. If a popup or manual check puts the deadline between
ticks, the last early tick realigns the same alarm. Missed checks never queue.

| Consecutive unchanged scheduled checks | Background target |
| -------------------------------------- | ----------------- |
| 0–2                                    | 5 minutes         |
| 3 (counter capped)                     | 10 minutes        |

The guarded encrypted update compares the full, unfiltered lists by PR ID
before replacing the previous snapshot. Membership, title, URL, repository,
author, timestamps, state, draft, requested reviewers, discovery sources,
review and CI status count. Ordering, hidden flags, preferences, ETags and
preview cards do not. The first reliable result sets the baseline. Empty
results, changes and manual refreshes reset the count. Pending or unknown CI
and optional lookup failures keep five minutes and require a fresh baseline.
A transient request flag catches failed reviews displayed as Pending and
running checks masked by a failure. Waiting for a human, stable failures and
confirmed No CI can be quiet.

Popup startup keeps five-minute freshness. An unchanged popup refresh preserves
the count. Manual refreshes, including those joining scheduled work, reset it.
Changing the effective query clears scheduling before the preference write.
Failure or a GitHub cooldown discards the extended interval. The cooldown
takes precedence on every network path. The first eligible tick after expiry
can fetch again. Large searches can hit a limit before any quiet streak forms.

Only an owned successful commit can advance the schedule. A remembered
session stores the tick, successful timestamp, count (null for unreliable
results) and a delivery retry flag in `storage.session`. These travel with
the existing password read. Restoring an older count of four to six caps it
at three and preserves the timestamps and delivery flag. The record contains
no PRs, account identifiers or queries. Other unlocks use memory only.
Earlier deadlines and new pending deliveries invalidate the old record before
publication so a worker restart can recover from the encrypted data.
Missing, stale, future or invalid records and failed schedule writes fall
back to normal polling. Sign-in, credential replacement, sign-out, expiry
and reset discard the old schedule.

Quiet periods can delay discovery and therefore notification by up to ten
minutes, plus browser delays, refresh time and any GitHub cooldown. A skipped
tick can still retry a previously throttled or failed delivery from encrypted
state without a GitHub request. With no retry due the skip avoids decryption.

The manager commits the complete PR list, successful refresh time, comparison
snapshot (`oldPullRequests`) and pending notification IDs in one guarded
encrypted write before updating the badge, popup or notifications. For the
same search, it prunes pending IDs that are no longer eligible and adds new
discoveries once, even when display is disabled or throttled.

A saved query change pauses replay. If `snapshotQuery` is still present at
commit, the new results become a silent baseline. The write clears the marker
and all pending IDs from the previous search, including overlaps. Returning to
the original query before that commit keeps its baseline and pending IDs.
Leading and trailing whitespace alone do not change snapshot ownership.
Failed, interrupted, superseded and cooldown-suppressed checks leave the
baseline and pending IDs intact.

Reviewed-only discoveries advance the comparison snapshot without seeding
pending notifications, including during first-run opt-in. Pending IDs that
become reviewed-only are pruned both on successful comparison and at replay,
so worker restart cannot replay historical reviews. A later transition from
reviewed-only to authored or outstanding-review discovery is eligible as new
relevant work. Unknown legacy sources and custom results preserve the original
notification rules. Existing first-run, preference, throttle, failure, and
session guards remain in effect.

Pending delivery is serialized separately from refresh execution and reads the
latest encrypted current snapshot. It groups all still-relevant pending IDs in
the existing notification format. Re-enabling notifications, restoring an
authenticated remembered session, password unlock, and a successful refresh
are safe replay opportunities; preference re-enablement does not require a
GitHub request. Delivery clears eligible IDs only after the browser notification
API accepts the notification. Preference suppression, either throttle, API
rejection, or session invalidation retains them for a later opportunity. Replay
uses the active session generation, so a locked session cannot decrypt data,
display, or commit delivery state. Hidden PRs remain eligible.

First-run notifications are off unless the separate local flag is enabled.
A successful empty search counts as an established baseline, so the next
eligible PR can trigger a notification. Without `lastSuccessfulRefreshAt`,
a non-empty legacy comparison list still establishes a baseline. An empty
legacy list with no success time follows the first-run preference.
New-PR notifications respect the encrypted notification preference. Error
notifications can be forced for selected authentication/session failures.
The notification helper reports displayed, preference-disabled, throttled,
failed and invalidated outcomes. The manager and notification helper both
limit duplicate delivery in memory. Their throttles reset when the background
context restarts.

Full Reset is coordinated by the background context so it can first invalidate
the active session and await queued encrypted-data mutations. It then removes
credentials, encrypted PR data and preferences, hidden IDs, rate-limit state,
first-run notification state, active notifications, badge state, and in-memory
refresh/notification throttles. The independent `theme-preference` local
storage value is intentionally retained.

Desired direction: notification eligibility, snapshot comparison, first-run
behaviour, preference handling, and duplicate prevention should be expressible
as deterministic logic independent of the browser notification API.

## Shared types and utilities

`src/types.ts` defines GitHub response fragments, the normalized `PullRequest`,
encrypted application data/preferences, filter state, sort options, and theme
preferences. Some component-local filter type declarations duplicate these
shared types today. Centralise domain definitions rather than adding further
duplicates when touching that area.

## High-level data flow

1. The popup initializes and asks the background context whether a password is
   remembered; otherwise it inspects encrypted local storage to select the
   appropriate authentication screen.
2. A new token is validated against GitHub and encrypted with the user's
   password. The popup sends the password/remember choice to the background.
3. A popup action or periodic alarm asks `prManager` to refresh.
4. `prManager` decrypts the token and fetches GitHub PR data. On success it
   commits the snapshot and notification state, updates the badge, sends
   `DATA_UPDATED` and attempts pending delivery. Errors can send `SHOW_ERROR`.
5. `usePullRequests` also watches encrypted storage changes. It decrypts the
   current data, merges separately stored hidden IDs, applies filters and sort
   order, and renders the dashboard.
6. Popup preference and hidden-state changes are sent as narrow mutation
   messages to the background, where they are serialized with refresh writes;
   refresh and custom-query actions are also sent to the background context.

## Chrome and Firefox portability

- Continue using WXT and `webextension-polyfill` rather than introducing raw,
  browser-specific access without a compatibility reason.
- The current Chrome build is Manifest V3 and uses `browser.action`; Firefox is
  built as Manifest V2 and may require `browser.browserAction`. Badge setup and
  updates already implement this fallback.
- Do not assume a persistent background process. Design state restoration and
  event handling for service-worker lifecycle interruptions.
- Validate changes in both `npm run build` and `npm run build:firefox`.
- Required CI E2E runs the built Chrome extension. Separate focused Firefox MV2
  runtime tests cover grouping, Advanced CI, detail caching and progressive
  loading.

## Boundaries to preserve

- Keep the product client-only unless an approved task changes that constraint.
- Keep GitHub transport/data-access concerns out of presentation components.
- Keep encryption and storage details behind service boundaries.
- Keep popup/background communication explicit and avoid hidden cross-context
  state assumptions.
- Keep shared transformations, filtering, comparisons, and notification
  decisions suitable for unit testing.
- Preserve Chrome and Firefox support together.
- Improve imperfect boundaries incrementally and only within the scope of an
  approved change.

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
in the main CI row; No CI and Unknown are checkboxes in an optional Advanced
popover. Its open state is local UI state, not a saved preference. Defaults and
Reset Filters include all five. An empty CI selection intentionally removes the
CI restriction (all states included), including after popup reopening. The menu
preserves this convention and the existing encrypted filter schema.

Legacy encrypted filters with all three original states selected
(or an empty selection, which previously meant all) expand to all five; restricted
selections retain exactly their selected states. A `ciStatusVersion: 1` marker
makes migration idempotent, including when users intentionally deselect the new
states. Normalization occurs on popup load and serialized background writes,
preserving other preferences and snapshots without changing encryption. Cached
Pending values remain Pending until a successful refresh; missing legacy CI
values filter as Unknown.

### CI pagination and completeness

The [check-run REST contract](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference)
supports `page` and `per_page` (default 30, maximum 100). CI requests explicitly
use `per_page=100`, retaining the existing default `latest` filter. They collect
all advertised runs before reducing them, with a budget of 10 pages / 1,000
runs per PR. A larger advertised count returns Unknown after the first request.
A stable nonnegative `total_count`, exact expected page sizes, valid run data,
and unique run IDs establish completeness. Missing counts, count changes,
duplicate IDs, short pages, contradictory terminal Link metadata, HTTP/network/
JSON failures, or an exhausted budget produce Unknown, even if a collected run
already failed. Session validity is checked before every page and after fetch,
JSON parsing and error classification; optional HTTP rate limits still carry
cooldown metadata. Pagination uses locally constructed URLs, not Link targets.

For 1�100 check runs (including 30, 31 and 45), CI makes one request; 101�200
need two, up to ten for 1,000. Exact multiples need no empty terminal request.
Zero runs still require one combined-status request. No review, discovery,
notification, storage, permission, or UI changes are involved.

The [combined-status contract](https://docs.github.com/en/rest/commits/statuses#get-the-combined-status-for-a-specific-reference)
provides a combined `state` based on the latest status for **all contexts**;
only the accompanying `statuses` list is paginated. We validate the summary,
count and default first page but do not enumerate that list or reduce its items.
Thus 145 legacy contexts still need only one combined-status request: a failing
or pending aggregate is authoritative even when all 30 visible contexts pass.
Pending with `total_count=0`, an empty status list, and no contradictory next
link confirms No CI; absent or unusable summary data returns Unknown.

GitHub also documents a server-side scope limit to the 1,000 most recent check
suites for this endpoint. Our pagination retains that endpoint's `latest`
semantics; it cannot recover history outside GitHub's advertised results.
Walking every check suite would change request volume and scope, so this change
does not add a separate suite-discovery traversal. The local run budget is a
resource bound, not a claim that run and suite counts are interchangeable.

## Isolated hybrid metadata experiment

`src/experiments/hybridMetadata/` evaluates batched GraphQL canonical metadata
with the existing REST identity, discovery, reviews and CI implementation. It is
imported only by tests/tooling and does not participate in extension refreshes.
See [why refreshes use REST](decisions/001-github-api-strategy.md) for the
compatibility constraints and measured cost of falling back to REST.
