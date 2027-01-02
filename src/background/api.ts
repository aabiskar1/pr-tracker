import { LARGE_SEARCH_THRESHOLD, SEARCH_RESULT_LIMIT } from '../refreshPreview';
import browser from 'webextension-polyfill';
import type {
    GitHubReview,
    CIStatus,
    GitHubCheckRun,
    PullRequest,
} from '../types';
import {
    analyzeGitHubHttpError,
    type GitHubApiErrorInfo,
} from '../utils/githubApiError';
import type { GitHubRateLimitCooldown } from '../utils/githubRateLimit';
import { GitHubRequests } from './githubRequests';
import { mapWithConcurrency } from '../utils/mapWithConcurrency';
import type { DetailCache } from './detailCache';
import {
    activityTimestamp,
    validatedRepositoryName,
} from '../utils/prGrouping';
import {
    assertRefreshSessionValid,
    type RefreshSessionContext,
    type SearchPage,
} from './refreshSession';

type Confirmation = {
    status: 'confirmation';
    page: SearchPage;
};
export type PullRequestFetchResult =
    | Confirmation
    | {
          status: 'success';
          pullRequests: PullRequest[];
          rateLimit?: GitHubRateLimitCooldown;
      }
    | { status: 'interrupted'; rateLimit: GitHubRateLimitCooldown }
    | { status: 'failure'; rateLimit?: GitHubRateLimitCooldown };

export type ApiErrorInfo = GitHubApiErrorInfo;

type NotificationHandler = (
    id: string | undefined,
    options: {
        type: 'basic';
        iconUrl: string;
        title: string;
        message: string;
    },
    forceShow?: boolean
) => Promise<void>;

type ReviewStatus = 'approved' | 'changes-requested' | 'pending';
type DetailedPullRequestResult =
    | { status: 'success'; pullRequest: PullRequest }
    | { status: 'failure'; response?: Response };
type SearchFetchResult =
    | { status: 'success'; urls: string[] }
    | { status: 'failure'; context: string; response?: Response };

// Constants
const NOTIFICATION_ICON = 'icons/icon-128.png';
const SEARCH_RESULTS_PER_PAGE = 100;
const SEARCH_MAX_PAGES = SEARCH_RESULT_LIMIT / SEARCH_RESULTS_PER_PAGE;
const REVIEWS_PER_PAGE = 100;
const REVIEWS_MAX_PAGES = 10;
const CI_CHECKS_PER_PAGE = 100;
const CI_CHECKS_MAX_PAGES = 10;
const CI_CHECKS_RESULT_LIMIT = CI_CHECKS_PER_PAGE * CI_CHECKS_MAX_PAGES;
// Four PRs keep the popup refresh responsive while bounding the optional
// review/CI fan-out far below GitHub's changeable secondary-limit ceilings.
export const PR_DETAIL_CONCURRENCY = 4;

// Error handling
export const analyzeHttpError = analyzeGitHubHttpError;

export async function handleApiError(
    response: Response,
    createNotification: NotificationHandler,
    context: string = 'API request',
    refreshSession?: RefreshSessionContext
): Promise<ApiErrorInfo> {
    assertRefreshSessionValid(refreshSession);
    const errorInfo =
        refreshSession?.requests?.limitError ??
        (await analyzeHttpError(response));
    assertRefreshSessionValid(refreshSession);
    console.error(
        `${context} failed with status: ${response.status}`,
        errorInfo.rateLimit ? errorInfo.rateLimit.classification : errorInfo
    );

    await createNotification(
        undefined,
        {
            type: 'basic',
            iconUrl: NOTIFICATION_ICON,
            title: 'PR Tracker Error',
            message: errorInfo.message,
        },
        errorInfo.isAuth
    );
    assertRefreshSessionValid(refreshSession);

    browser.runtime.sendMessage({
        type: 'SHOW_ERROR',
        message: errorInfo.message,
    });

    return errorInfo;
}

// API Functions
function getNextReviewPageUrl(
    linkHeader: string | null,
    currentUrl: string,
    reviewsUrl: string,
    nextPage: number
): string | null {
    if (!linkHeader) return null;

    let nextUrl: string | null = null;
    for (const link of linkHeader.split(',')) {
        const match = /^\s*<([^<>]+)>;\s*rel="([^"]+)"\s*$/.exec(link);
        if (!match?.[1]) throw new Error('Invalid review pagination link');
        if (match[2] !== 'next') continue;
        if (nextUrl) throw new Error('Duplicate review next-page link');
        const target = new URL(match[1]);
        const endpoint = new URL(reviewsUrl);
        const parameters = target.searchParams;
        if (
            target.origin !== endpoint.origin ||
            target.pathname !== endpoint.pathname ||
            target.hash ||
            parameters.get('per_page') !== String(REVIEWS_PER_PAGE) ||
            parameters.get('page') !== String(nextPage) ||
            [...parameters.keys()].some(
                (key) => key !== 'per_page' && key !== 'page'
            ) ||
            [...parameters.keys()].length !== 2 ||
            target.href === currentUrl
        ) {
            throw new Error('Invalid review next-page target');
        }
        nextUrl = target.href;
    }
    return nextUrl;
}

async function getReviewStatus(
    prUrl: string,
    token: string,
    requests: GitHubRequests,
    refreshSession?: RefreshSessionContext
): Promise<ReviewStatus> {
    try {
        assertRefreshSessionValid(refreshSession);
        const reviewsUrl = `${prUrl}/reviews`;
        let pageUrl: string | null =
            `${reviewsUrl}?per_page=${REVIEWS_PER_PAGE}`;
        const latestReviews = new Map<number, string>();
        const visitedUrls = new Set<string>();
        for (let page = 1; page <= REVIEWS_MAX_PAGES; page++) {
            assertRefreshSessionValid(refreshSession);
            if (!pageUrl || visitedUrls.has(pageUrl))
                throw new Error('Repeated review pagination page');
            visitedUrls.add(pageUrl);
            const response = await requests.get(
                'reviews',
                pageUrl,
                token,
                refreshSession
            );
            assertRefreshSessionValid(refreshSession);
            if (!response?.ok) {
                requests.needsFollowUp = true;
                return 'pending';
            }

            const data: unknown = await response.json();
            assertRefreshSessionValid(refreshSession);
            if (
                !Array.isArray(data) ||
                data.length > REVIEWS_PER_PAGE ||
                !data.every(
                    (review: unknown) =>
                        isRecord(review) &&
                        isRecord(review.user) &&
                        Number.isSafeInteger(review.user.id) &&
                        Number(review.user.id) >= 0 &&
                        typeof review.state === 'string' &&
                        [
                            'APPROVED',
                            'CHANGES_REQUESTED',
                            'COMMENTED',
                            'DISMISSED',
                            'PENDING',
                        ].includes(review.state)
                )
            ) {
                throw new Error('Invalid review response');
            }
            const reviews = data as GitHubReview[];
            for (const review of reviews) {
                latestReviews.set(review.user.id, review.state);
            }
            pageUrl = getNextReviewPageUrl(
                response.headers.get('link'),
                pageUrl,
                reviewsUrl,
                page + 1
            );
            assertRefreshSessionValid(refreshSession);
            if (!pageUrl) break;
            if (page === REVIEWS_MAX_PAGES)
                throw new Error('Review pagination limit reached');
        }

        assertRefreshSessionValid(refreshSession);
        const states = Array.from(latestReviews.values());
        if (states.includes('CHANGES_REQUESTED')) return 'changes-requested';
        if (states.includes('APPROVED')) return 'approved';
        return 'pending';
    } catch {
        assertRefreshSessionValid(refreshSession);
        requests.needsFollowUp = true;
        console.error('Error fetching review status');
        return 'pending';
    }
}

async function getCIStatus(
    repoUrl: string,
    headSha: string,
    token: string,
    requests: GitHubRequests,
    refreshSession?: RefreshSessionContext
): Promise<CIStatus> {
    try {
        const checkRuns: GitHubCheckRun[] = [];
        const seenIds = new Set<number>();
        let totalCount: number | undefined;
        // GitHub supports at most 100 per page. Bound fan-out, retaining the
        // default latest-run filter. Never reduce a partial collection.
        for (let page = 1; page <= CI_CHECKS_MAX_PAGES; page++) {
            assertRefreshSessionValid(refreshSession);
            const checksUrl = `${repoUrl}/commits/${headSha}/check-runs?per_page=${CI_CHECKS_PER_PAGE}&page=${page}`;
            const response = await requests.get(
                'checks',
                checksUrl,
                token,
                refreshSession
            );
            assertRefreshSessionValid(refreshSession);
            if (!response?.ok) return 'unknown';
            const data = await response.json();
            assertRefreshSessionValid(refreshSession);
            if (
                !isRecord(data) ||
                !Array.isArray(data.check_runs) ||
                !Number.isSafeInteger(data.total_count) ||
                Number(data.total_count) < 0 ||
                // A conservative per-PR work budget; do not evaluate beyond it.
                Number(data.total_count) > CI_CHECKS_RESULT_LIMIT ||
                (totalCount !== undefined && data.total_count !== totalCount) ||
                data.check_runs.length !==
                    Math.min(
                        CI_CHECKS_PER_PAGE,
                        Number(data.total_count) - checkRuns.length
                    ) ||
                !data.check_runs.every(
                    (run: unknown) =>
                        isRecord(run) &&
                        Number.isSafeInteger(run.id) &&
                        Number(run.id) >= 0 &&
                        [
                            'queued',
                            'in_progress',
                            'waiting',
                            'pending',
                            'requested',
                            'completed',
                        ].includes(String(run.status)) &&
                        (run.status === 'completed'
                            ? [
                                  'success',
                                  'failure',
                                  'timed_out',
                                  'cancelled',
                                  'neutral',
                                  'skipped',
                                  'action_required',
                                  'stale',
                                  'startup_failure',
                              ].includes(String(run.conclusion))
                            : run.conclusion === null)
                )
            )
                return 'unknown';
            totalCount = Number(data.total_count);
            for (const run of data.check_runs) {
                if (seenIds.has(run.id)) return 'unknown';
                seenIds.add(run.id);
                if (run.status !== 'completed') requests.needsFollowUp = true;
                checkRuns.push(run);
            }
            if (checkRuns.length === totalCount) {
                // Contradictory pagination metadata is not proof of completeness.
                if (
                    /rel\s*=\s*["']?next\b/i.test(
                        response.headers.get('link') ?? ''
                    )
                )
                    return 'unknown';
                break;
            }
        }
        if (totalCount === undefined || checkRuns.length !== totalCount)
            return 'unknown';

        if (checkRuns.length === 0) {
            // The combined state covers ALL contexts, even when statuses is
            // paginated. We consume the authoritative summary, not a page reduction.
            // https://docs.github.com/en/rest/commits/statuses#get-the-combined-status-for-a-specific-reference
            const statusUrl = `${repoUrl}/commits/${headSha}/status`;
            assertRefreshSessionValid(refreshSession);
            const statusResp = await requests.get(
                'status',
                statusUrl,
                token,
                refreshSession
            );
            assertRefreshSessionValid(refreshSession);
            if (statusResp?.ok) {
                const statusData = await statusResp.json();
                assertRefreshSessionValid(refreshSession);
                if (
                    !isRecord(statusData) ||
                    !Array.isArray(statusData.statuses) ||
                    !['success', 'failure', 'error', 'pending'].includes(
                        String(statusData.state)
                    ) ||
                    !Number.isSafeInteger(statusData.total_count) ||
                    Number(statusData.total_count) <
                        statusData.statuses.length ||
                    statusData.statuses.length > 30 ||
                    (Number(statusData.total_count) > 0 &&
                        statusData.statuses.length !==
                            Math.min(30, Number(statusData.total_count))) ||
                    !statusData.statuses.every(
                        (context: unknown) =>
                            isRecord(context) &&
                            ['success', 'failure', 'error', 'pending'].includes(
                                String(context.state)
                            )
                    )
                )
                    return 'unknown';
                if (statusData.statuses.length === 0) {
                    return statusData.total_count === 0 &&
                        !/rel\s*=\s*["']?next\b/i.test(
                            statusResp.headers.get('link') ?? ''
                        ) &&
                        statusData.state === 'pending'
                        ? 'no-ci'
                        : 'unknown';
                }
                if (
                    statusData.statuses.some(
                        (context: { state: string }) =>
                            context.state === 'pending'
                    )
                )
                    requests.needsFollowUp = true;
                if (
                    statusData.state === 'failure' ||
                    statusData.state === 'error'
                )
                    return 'failing';
                if (statusData.state === 'success') return 'passing';
                if (statusData.state === 'pending') return 'pending';
            }
            return 'unknown';
        }

        const hasFailure = checkRuns.some(
            (run: { status: string; conclusion: string | null }) =>
                run.conclusion === 'failure' || run.conclusion === 'timed_out'
        );
        if (hasFailure) return 'failing';

        const allPassed = checkRuns.every(
            (run: { status: string; conclusion: string | null }) =>
                run.status === 'completed' && run.conclusion === 'success'
        );
        if (allPassed) return 'passing';

        return 'pending';
    } catch {
        assertRefreshSessionValid(refreshSession);
        console.error('Error fetching CI status');
        return 'unknown';
    }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;

const nestedRecord = (
    value: Record<string, unknown>,
    key: string
): Record<string, unknown> | undefined => {
    const nested = value[key];
    return isRecord(nested) ? nested : undefined;
};

function getCIContext(
    value: unknown
): { repoUrl: string; headSha: string } | null {
    if (!isRecord(value)) return null;

    const head = nestedRecord(value, 'head');
    const base = nestedRecord(value, 'base');
    const repo = base ? nestedRecord(base, 'repo') : undefined;
    if (
        typeof head?.sha !== 'string' ||
        head.sha.length === 0 ||
        typeof repo?.url !== 'string' ||
        repo.url.length === 0
    ) {
        return null;
    }

    return { repoUrl: repo.url, headSha: head.sha };
}

function mapPullRequestDetail(
    value: unknown,
    reviewStatus: ReviewStatus,
    ciStatus: CIStatus
): PullRequest | null {
    if (!isRecord(value)) return null;

    const id = value.id;
    const htmlUrl = value.html_url;
    if (
        typeof id !== 'number' ||
        !Number.isFinite(id) ||
        typeof htmlUrl !== 'string' ||
        htmlUrl.length === 0
    ) {
        return null;
    }

    const base = nestedRecord(value, 'base');
    const baseRepo = base ? nestedRecord(base, 'repo') : undefined;
    const repository = nestedRecord(value, 'repository');
    let repositoryName =
        typeof baseRepo?.name === 'string'
            ? baseRepo.name
            : typeof repository?.name === 'string'
              ? repository.name
              : undefined;

    if (!repositoryName) {
        try {
            repositoryName = new URL(htmlUrl).pathname.split('/')[2];
        } catch {
            return null;
        }
    }
    if (!repositoryName) return null;

    const requestedReviewers = Array.isArray(value.requested_reviewers)
        ? value.requested_reviewers.filter(
              (reviewer): reviewer is { login: string; avatar_url: string } =>
                  isRecord(reviewer) &&
                  typeof reviewer.login === 'string' &&
                  typeof reviewer.avatar_url === 'string'
          )
        : [];
    const user = nestedRecord(value, 'user');
    const author =
        typeof user?.login === 'string' && typeof user.avatar_url === 'string'
            ? { login: user.login, avatar_url: user.avatar_url }
            : undefined;

    return {
        id,
        title: typeof value.title === 'string' ? value.title : 'Untitled PR',
        html_url: htmlUrl,
        repository: {
            name: repositoryName,
            ...(validatedRepositoryName(baseRepo?.full_name)
                ? { full_name: validatedRepositoryName(baseRepo?.full_name) }
                : {}),
        },
        ...(activityTimestamp(value.updated_at) !== undefined
            ? { updated_at: value.updated_at as string }
            : {}),
        state: typeof value.state === 'string' ? value.state : 'open',
        draft: typeof value.draft === 'boolean' ? value.draft : false,
        created_at:
            typeof value.created_at === 'string'
                ? value.created_at
                : new Date().toISOString(),
        requested_reviewers: requestedReviewers,
        review_status: reviewStatus,
        ci_status: ciStatus,
        author,
    };
}

async function reportIncompleteRefresh(
    createNotification: NotificationHandler,
    response?: Response,
    refreshSession?: RefreshSessionContext,
    limitError?: ApiErrorInfo
): Promise<ApiErrorInfo | null> {
    assertRefreshSessionValid(refreshSession);
    const errorInfo =
        limitError ?? (response ? await analyzeHttpError(response) : null);
    assertRefreshSessionValid(refreshSession);
    const message = `GitHub data could not be refreshed completely. Your cached pull requests were preserved.${errorInfo ? ` ${errorInfo.message}` : ''}`;

    await createNotification(
        undefined,
        {
            type: 'basic',
            iconUrl: NOTIFICATION_ICON,
            title: 'PR Tracker Error',
            message,
        },
        errorInfo?.isAuth ?? false
    );
    assertRefreshSessionValid(refreshSession);
    browser.runtime.sendMessage({ type: 'SHOW_ERROR', message });
    return errorInfo;
}

// GitHub uses /issues/ API URLs for both kinds. Only skip a record without
// PR metadata if its browser URL also identifies the same ordinary issue.
function isOrdinaryIssue(item: Record<string, unknown>): boolean {
    if (
        typeof item.url !== 'string' ||
        typeof item.id !== 'number' ||
        !Number.isSafeInteger(item.id) ||
        item.id <= 0
    )
        return false;
    const match =
        /^https:\/\/api\.github\.com\/repos\/([\w-]+\/(?!\.{1,2}\/)[\w.-]+)\/issues\/([1-9]\d*)$/.exec(
            item.url
        );
    return (
        !!match &&
        Number(match[2]) === item.number &&
        item.html_url === `https://github.com/${match[1]}/issues/${match[2]}`
    );
}

function parseSearchResponse(value: unknown): SearchPage | null {
    if (!isRecord(value)) return null;

    const totalCount = value.total_count;
    const incompleteResults = value.incomplete_results;
    const items = value.items;
    if (
        typeof totalCount !== 'number' ||
        !Number.isSafeInteger(totalCount) ||
        totalCount < 0 ||
        typeof incompleteResults !== 'boolean' ||
        !Array.isArray(items) ||
        items.length > SEARCH_RESULTS_PER_PAGE
    ) {
        return null;
    }

    const urls: string[] = [];
    for (const item of items) {
        if (!isRecord(item)) return null;
        if (!('pull_request' in item) && isOrdinaryIssue(item)) continue;
        const url = nestedRecord(item, 'pull_request')?.url;
        if (
            typeof url !== 'string' ||
            !/^https:\/\/api\.github\.com\/repos\/[\w-]+\/(?!\.{1,2}\/)[\w.-]+\/pulls\/[1-9]\d*$/.test(
                url
            )
        )
            return null;
        urls.push(url);
    }
    return { totalCount, incompleteResults, rawCount: items.length, urls };
}

async function fetchSearchResults(
    query: string,
    token: string,
    context: string,
    requests: GitHubRequests,
    refreshSession?: RefreshSessionContext,
    firstPage?: SearchPage
): Promise<SearchFetchResult | Confirmation> {
    const urls: string[] = [];
    let received = firstPage?.rawCount ?? 0;
    let targetCount = firstPage
        ? Math.min(firstPage.totalCount, SEARCH_RESULT_LIMIT)
        : null;
    if (firstPage) {
        urls.push(...firstPage.urls);
        refreshSession?.onProgress?.({
            stage: 'search',
            received: firstPage.rawCount,
        });
    }

    for (let page = firstPage ? 2 : 1; page <= SEARCH_MAX_PAGES; page += 1) {
        assertRefreshSessionValid(refreshSession);
        const pageContext = `${context} (page ${page})`;
        let response: Response | undefined;
        try {
            response = await requests.get(
                'search',
                `https://api.github.com/search/issues?q=${encodeURIComponent(query)}&per_page=${SEARCH_RESULTS_PER_PAGE}&page=${page}`,
                token,
                refreshSession
            );
            assertRefreshSessionValid(refreshSession);
        } catch {
            assertRefreshSessionValid(refreshSession);
            console.error(`${pageContext} failed`);
            return { status: 'failure', context: pageContext };
        }

        if (!response?.ok) {
            return { status: 'failure', context: pageContext, response };
        }

        let rawData: unknown;
        try {
            rawData = await response.json();
            assertRefreshSessionValid(refreshSession);
        } catch {
            assertRefreshSessionValid(refreshSession);
            console.error(`${pageContext} returned invalid JSON`);
            return { status: 'failure', context: pageContext };
        }

        const data = parseSearchResponse(rawData);
        if (!data) {
            console.error(`${pageContext} returned an unusable response`);
            return { status: 'failure', context: pageContext };
        }
        if (data.incompleteResults) {
            console.error(`${pageContext} returned incomplete results`);
            return { status: 'failure', context: pageContext };
        }

        const count = Math.min(data.totalCount, SEARCH_RESULT_LIMIT);
        targetCount ??= count;
        received += data.rawCount;
        if (count !== targetCount || received > targetCount) {
            console.error(`${pageContext} returned an inconsistent count`);
            return { status: 'failure', context: pageContext };
        }
        if (
            page === 1 &&
            refreshSession?.requireConfirmation &&
            data.totalCount > LARGE_SEARCH_THRESHOLD &&
            data.rawCount === SEARCH_RESULTS_PER_PAGE
        )
            return { status: 'confirmation', page: data };
        refreshSession?.onProgress?.({
            stage: 'search',
            received: data.rawCount,
        });
        urls.push(...data.urls);
        if (received === targetCount) return { status: 'success', urls };

        if (data.rawCount < SEARCH_RESULTS_PER_PAGE) {
            console.error(`${pageContext} ended before the reported count`);
            return { status: 'failure', context: pageContext };
        }
    }

    return { status: 'failure', context };
}

async function reportSearchFailure(
    result: Extract<SearchFetchResult, { status: 'failure' }>,
    createNotification: NotificationHandler,
    refreshSession?: RefreshSessionContext
): Promise<ApiErrorInfo | null> {
    assertRefreshSessionValid(refreshSession);
    if (result.response) {
        return handleApiError(
            result.response,
            createNotification,
            result.context,
            refreshSession
        );
    }
    return reportIncompleteRefresh(
        createNotification,
        undefined,
        refreshSession
    );
}

export async function fetchPullRequests(
    token: string,
    user: { login: string; avatar_url: string },
    customQuery: string | undefined,
    createNotification: NotificationHandler,
    refreshSession?: RefreshSessionContext,
    detailCache?: DetailCache
): Promise<PullRequestFetchResult> {
    assertRefreshSessionValid(refreshSession);
    const requests = refreshSession?.requests ?? new GitHubRequests();
    const incomplete = async (
        response?: Response
    ): Promise<PullRequestFetchResult> => {
        await reportIncompleteRefresh(
            createNotification,
            response,
            refreshSession,
            requests.limitError
        );
        return requests.cooldown
            ? { status: 'interrupted', rateLimit: requests.cooldown }
            : { status: 'failure' };
    };
    const urls: string[] = [];
    const discoverySources = new Map<
        string,
        NonNullable<PullRequest['discoverySources']>
    >();

    const custom = Boolean(customQuery?.trim());
    if (customQuery && custom) {
        const customResult = await fetchSearchResults(
            customQuery,
            token,
            'Custom PR search',
            requests,
            refreshSession,
            refreshSession?.firstPage
        );
        assertRefreshSessionValid(refreshSession);
        if (customResult.status === 'confirmation') return customResult;
        if (customResult.status === 'failure') {
            if (requests.cooldown) return incomplete();
            // A 422 can also mean the search is inaccessible or was rejected as spam.
            // Keep feedback in the popup, without recurring background notifications.
            if (customResult.response?.status === 422) {
                try {
                    await browser.runtime.sendMessage({
                        type: 'SHOW_ERROR',
                        message:
                            "GitHub couldn't run this search. Check your query and repository access, then try again.",
                    });
                } catch {
                    // The popup may be closed during a scheduled check.
                }
                return { status: 'failure' };
            }
            await reportSearchFailure(
                customResult,
                createNotification,
                refreshSession
            );
            return { status: 'failure' };
        }
        urls.push(...customResult.urls);
    } else {
        const searchQuery = `is:open is:pr author:${user.login} archived:false`;
        const assignedQuery = `is:open is:pr review-requested:${user.login} archived:false`;
        const reviewedQuery = `is:open is:pr reviewed-by:${user.login} archived:false`;

        const [authoredResult, reviewResult, reviewedResult] =
            await Promise.all([
                fetchSearchResults(
                    searchQuery,
                    token,
                    'Authored PR search',
                    requests,
                    refreshSession
                ),
                fetchSearchResults(
                    assignedQuery,
                    token,
                    'Review PR search',
                    requests,
                    refreshSession
                ),
                fetchSearchResults(
                    reviewedQuery,
                    token,
                    'Reviewed PR search',
                    requests,
                    refreshSession
                ),
            ]);
        assertRefreshSessionValid(refreshSession);

        if (
            authoredResult.status !== 'success' ||
            reviewResult.status !== 'success' ||
            reviewedResult.status !== 'success'
        ) {
            const failure = [authoredResult, reviewResult, reviewedResult].find(
                (result) => result.status === 'failure'
            );
            if (requests.cooldown || !failure) return incomplete();
            await reportSearchFailure(
                failure,
                createNotification,
                refreshSession
            );
            return { status: 'failure' };
        }

        for (const [result, source] of [
            [authoredResult, 'authored'],
            [reviewResult, 'review-requested'],
            [reviewedResult, 'reviewed'],
        ] as const) {
            urls.push(...result.urls);
            for (const url of result.urls) {
                const sources = discoverySources.get(url) ?? [];
                if (!sources.includes(source)) sources.push(source);
                discoverySources.set(url, sources);
            }
        }
    }

    const prUrls = [...new Set(urls)];
    const completedIds = new Set<number>();
    const reportLoaded = () =>
        refreshSession?.onProgress?.({
            stage: 'load',
            completed: completedIds.size,
            total: prUrls.length,
        });
    if (prUrls.length) reportLoaded();

    // Search indexing can lag a merge/close. Use canonical state for both
    // completed cards and the final list.
    const include = (pr: PullRequest) => custom || pr.state === 'open';

    // Canonical PR details are required and validated before optional review
    // and CI requests begin. Missing reviews become pending and missing CI becomes unknown.
    const getPRDetails = async (
        prUrl: string,
        token: string
    ): Promise<DetailedPullRequestResult> => {
        let completed: PullRequest;
        try {
            assertRefreshSessionValid(refreshSession);
            let cachedDetail = detailCache?.lookup(prUrl) ?? null;
            if (
                cachedDetail &&
                !mapPullRequestDetail(cachedDetail.detail, 'pending', 'pending')
            ) {
                detailCache?.discard(prUrl);
                cachedDetail = null;
            }

            const prResponse = await requests.get(
                'detail',
                prUrl,
                token,
                refreshSession,
                cachedDetail?.etag
            );
            assertRefreshSessionValid(refreshSession);
            if (!prResponse) return { status: 'failure' };
            detailCache?.observe(prResponse);

            if (
                !prResponse.ok &&
                !(prResponse.status === 304 && cachedDetail)
            ) {
                console.error(
                    `Required PR detail request failed with status: ${prResponse.status}`
                );
                return { status: 'failure', response: prResponse };
            }

            const prData: unknown =
                prResponse.status === 304 && cachedDetail
                    ? cachedDetail.detail
                    : await prResponse.json();
            assertRefreshSessionValid(refreshSession);
            const pullRequest = mapPullRequestDetail(
                prData,
                'pending',
                'pending'
            );
            if (!pullRequest) {
                console.error('Required PR detail response was unusable');
                return { status: 'failure' };
            }

            const ciContext = getCIContext(prData);
            if (prResponse.status === 304) {
                detailCache?.record304(prResponse);
            } else {
                detailCache?.record(prUrl, prResponse, prData, {
                    id: pullRequest.id,
                    html_url: pullRequest.html_url,
                    title: pullRequest.title,
                    state: pullRequest.state,
                    draft: pullRequest.draft,
                    created_at: pullRequest.created_at,
                    updated_at: pullRequest.updated_at,
                    requested_reviewers: pullRequest.requested_reviewers,
                    user: pullRequest.author,
                    base: {
                        repo: {
                            name: pullRequest.repository.name,
                            full_name: pullRequest.repository.full_name,
                            url: ciContext?.repoUrl,
                        },
                    },
                    head: { sha: ciContext?.headSha },
                });
            }

            const [reviewResult, ciResult] = await Promise.all([
                getReviewStatus(prUrl, token, requests, refreshSession),
                ciContext
                    ? getCIStatus(
                          ciContext.repoUrl,
                          ciContext.headSha,
                          token,
                          requests,
                          refreshSession
                      )
                    : ('unknown' as const),
            ]);
            assertRefreshSessionValid(refreshSession);
            completed = {
                ...pullRequest,
                ...(discoverySources.has(prUrl)
                    ? { discoverySources: discoverySources.get(prUrl) }
                    : {}),
                review_status: reviewResult,
                ci_status: ciResult,
            };
        } catch {
            assertRefreshSessionValid(refreshSession);
            console.error('Error fetching PR details');
            return { status: 'failure' };
        }
        completedIds.add(completed.id);
        reportLoaded();
        if (include(completed)) refreshSession?.onPullRequest?.(completed);
        return { status: 'success', pullRequest: completed };
    };

    console.log('Fetching detailed PR information...');
    const detailResults = await mapWithConcurrency(
        prUrls,
        PR_DETAIL_CONCURRENCY,
        (url) => getPRDetails(url, token),
        {
            stopScheduling: () => requests.stopped,
        }
    );
    assertRefreshSessionValid(refreshSession);
    const successfulDetails = detailResults.filter(
        (result) => result.status === 'success'
    );
    requests.completed = successfulDetails.length;
    requests.unstarted = prUrls.length - detailResults.length;
    // Check coverage before canonical closed-state filtering and ID deduplication.
    // A stopped pool can return only successes and still be missing queued PRs.
    if (successfulDetails.length !== prUrls.length) {
        return incomplete(
            detailResults.find((result) => result.status === 'failure')
                ?.response
        );
    }
    const uniquePRs = Array.from(
        new Map(
            successfulDetails
                .filter((result) => include(result.pullRequest))
                .map((result) => [result.pullRequest.id, result.pullRequest])
        ).values()
    );

    const rateLimit = requests.cooldown;
    return {
        status: 'success',
        pullRequests: uniquePRs,
        ...(rateLimit ? { rateLimit } : {}),
    };
}
