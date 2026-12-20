# Use REST for GitHub refreshes

PR Tracker uses REST for discovery, pull request details, reviews and CI.
The [hybrid client](../../src/experiments/hybridMetadata/) is isolated to
tests and measurement tools.

## Why the response fields matter

A reviewer can request changes and later approve the same PR. The extension
needs each reviewer's latest submitted state to decide which reviews still
count. The GraphQL prototype used `reviewDecision`, which loses that history.
Likewise, `statusCheckRollup.state` combines checks and legacy statuses. The
extension gives check runs priority and consults legacy statuses only when
there are no runs.

The prototype also rejected a whole response when an optional field failed.
An unavailable CI result should leave the PR visible with Unknown CI. A
missing required detail must instead preserve the last successful snapshot.

## What batching saved

The hybrid experiment kept REST discovery, reviews and CI, batching only
PR metadata through GraphQL. It fell back to REST when it could not establish
equivalent metadata. For 40 open PRs, 22 needed fallback. HTTP requests fell
from 139 to 123, but median elapsed time rose from 9.76 to 10.15 seconds.
The hybrid client was also slower at 5 and 20 PRs.

These were two paired command-line trials per size with the same discovery
results replayed to both clients. They tell us little about typical browser
latency. Revisit batching if it can preserve field values, pagination,
permissions and failure handling while improving repeated browser refreshes
on representative workloads. Count fallback requests in that comparison.

## Evidence

- [GraphQL prototype and behaviour gaps](https://github.com/aabiskar1/pr-tracker/pull/99)
- [Metadata batching](https://github.com/aabiskar1/pr-tracker/pull/101) and [compatibility follow-up](https://github.com/aabiskar1/pr-tracker/pull/102)
- [Open PR measurements](../measurements/hybrid-compatibility-live-open-2026-10-31.json)
  and [trial methodology](https://github.com/aabiskar1/pr-tracker/blob/5a8dc636b38d177fd564f1211e0db8a8137a7f85/docs/hybrid-metadata-compatibility.md)
- [Conditional requests in the REST pipeline](002-incremental-refresh.md)
