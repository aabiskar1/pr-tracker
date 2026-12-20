# Revalidate pull request details with ETags

Every refresh still requests the canonical details of each discovered PR.
We use conditional requests to reduce downloaded data and primary API quota
usage. Reviews can change without a new commit, and checks can finish on the
same SHA. Neither the PR timestamp nor its head SHA establishes that those
results are current. Fetch reviews and CI independently on every refresh.

## When a cached detail is safe to use

After identifying the account, the refresh looks for an encrypted entry
scoped to that account and token, the exact request URL and the requested
representation. A matching entry supplies `If-None-Match`. Only a 304 with
a valid matching projection permits reuse. A fresh 200 replaces the entry
or removes it if there is no usable ETag.

A 304 without a valid body is a required-detail failure. As with other
required-detail failures, retain the last successful snapshot and discard
staged cache changes. Save the encrypted snapshot first. If the subsequent
cache write fails, the snapshot is still usable.

The [detail cache](../../src/background/detailCache.ts) retains only fields
needed for mapping and CI lookup. Entries expire after 24 hours. Limit the
cache to 100 entries, 64 KiB per projection and 1 MiB of projections in total.
An oversized response can still serve the current refresh. Token replacement,
sign-out and Full Reset clear the cache.

## What the pilot showed

In an authenticated sample, 15 initial detail requests returned 281,919 body
bytes. All 15 repeat requests returned 304, with no response bodies and no
observed primary quota consumption. Both passes made 15 requests. Secondary
limits still apply. This sample cannot predict a typical hit rate or establish
a faster end-to-end refresh.

Before extending caching to another endpoint, show that revalidation covers
every page, preserves failure handling and saves enough data or quota to
justify storing more account information.

See the [request analysis](https://github.com/aabiskar1/pr-tracker/pull/105),
[implementation](https://github.com/aabiskar1/pr-tracker/pull/106), [validation tools](https://github.com/aabiskar1/pr-tracker/pull/108)
and [original measurements](https://github.com/aabiskar1/pr-tracker/blob/5a8dc636b38d177fd564f1211e0db8a8137a7f85/docs/investigations/encrypted-etag-cache-pilot.md).
