import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import browser from 'webextension-polyfill';
import { GitHubRequests } from '../../src/background/githubRequests';
import { fetchPullRequests } from '../../src/background/api';
import {
    checkPullRequests,
    activatePullRequestSession,
} from '../../src/background/prManager';
import { state } from '../../src/background/state';
import {
    setBadgeText,
    createNotification,
} from '../../src/background/notifications';
import { encryptAppData } from '../../src/services/secureStorage';
import * as limits from '../../src/utils/githubRateLimit';
import { GITHUB_RATE_LIMIT_COOLDOWN_KEY } from '../../src/background/githubRateLimit';
import {
    createNotificationMock,
    prUrl,
    USER,
    TOKEN,
    installFetch,
    searchResponse,
    searchItem,
    jsonResponse,
    prDetail,
} from './api-test-helpers';

const fixture = vi.hoisted(() => ({
    save: vi.fn(async () => 1),
    local: {} as Record<string, unknown>,
    data: {
        pullRequests: [{ id: 501, hidden: true }],
        oldPullRequests: [{ id: 501, hidden: true }],
        pendingNotificationPullRequestIds: [501],
        lastUpdated: '2026-06-01T10:00:00.000Z',
        lastSuccessfulRefreshAt: '2026-06-01T10:00:00.000Z',
        preferences: {
            customQuery: 'is:pr',
            largeSearchAccepted: true,
            sort: 'oldest',
        },
    },
}));
vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: { sendMessage: vi.fn(async () => undefined) },
        storage: {
            local: {
                get: async () => fixture.local,
                set: async (values: Record<string, unknown>) =>
                    Object.assign(fixture.local, values),
                remove: async (key: string) => delete fixture.local[key],
            },
        },
    },
}));
vi.mock('../../src/services/secureStorage', () => ({
    decryptToken: async () => TOKEN,
    decryptAppData: async () => structuredClone(fixture.data),
    decryptHiddenPrIds: async () => [501],
    encryptAppData: vi.fn(),
    createDetailCacheCipher: async () => ({
        load: async () => null,
        save: fixture.save,
    }),
}));
vi.mock('../../src/background/notifications', () => ({
    setBadgeText: vi.fn(),
    createNotification: vi.fn(async () => 'displayed'),
}));

beforeEach(() => {
    vi.clearAllMocks();
    activatePullRequestSession();
    state.sessionPassword = 'fixture';
    fixture.local = {};
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it.each([20, 40, 100, 250, 500, 1000])(
    'stops a %i-PR refresh on the first review limit and preserves the complete snapshot',
    async (count) => {
        // Hold the other three canonical responses until the first review is
        // classified. They may settle but must not dispatch their own reviews or CI.
        const peers = Promise.withResolvers<void>();
        let detected = false;
        let afterLimit = 0;
        const derive = limits.deriveGitHubRateLimitCooldown;
        vi.spyOn(limits, 'deriveGitHubRateLimitCooldown').mockImplementation(
            (...args) => {
                const result = derive(...args);
                if (result) {
                    detected = true;
                    setImmediate(peers.resolve);
                }
                return result;
            }
        );
        const items = Array.from({ length: count }, (_, i) =>
            searchItem(i + 1)
        );
        const requests = installFetch(async (url) => {
            if (detected) afterLimit++;
            if (url.endsWith('/user')) return jsonResponse(USER);
            if (url.includes('/search/issues')) {
                const start =
                    (Number(new URL(url).searchParams.get('page')) - 1) * 100;
                return searchResponse(items.slice(start, start + 100), {
                    total_count: count,
                });
            }
            if (url.includes('/reviews'))
                return url.includes('/pulls/1/')
                    ? jsonResponse({}, 429, {
                          'retry-after': '90',
                          'x-ratelimit-resource': 'core',
                          'x-ratelimit-remaining': '3',
                      })
                    : jsonResponse([]);
            if (url.includes('/check-runs'))
                return jsonResponse({
                    total_count: 1,
                    check_runs: [
                        { id: 1, status: 'completed', conclusion: 'success' },
                    ],
                });
            const id = Number(url.split('/').at(-1));
            if (id !== 1) await peers.promise;
            return jsonResponse(prDetail(id), 200, { etag: '"new"' });
        });
        await checkPullRequests(true);
        expect(console.debug).toHaveBeenCalledExactlyOnceWith('PR refresh', {
            outcome: 'interrupted',
            durationMs: expect.any(Number),
            counts: {
                user: 1,
                search: Math.ceil(count / 100),
                detail: 4,
                reviews: 1,
                checks: 1,
                status: 0,
            },
            remaining: { core: 3 },
            completed: 4,
            unstarted: count - 4,
            cooldown: 'generic',
        });
        expect(detected).toBe(true);
        expect(afterLimit).toBe(0);
        expect(requests).toHaveBeenCalledTimes(
            1 + Math.ceil(count / 100) + 4 + 2
        );
        expect(fixture.local[GITHUB_RATE_LIMIT_COOLDOWN_KEY]).toMatchObject({
            deadlineSource: 'retry-after',
        });
        expect(encryptAppData).not.toHaveBeenCalled();
        expect(fixture.save).not.toHaveBeenCalled();
        expect(setBadgeText).not.toHaveBeenCalled();
        expect(browser.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                type: 'SHOW_ERROR',
                message: expect.stringMatching(/rate limit/i),
            })
        );
        expect(createNotification).toHaveBeenCalledExactlyOnceWith(
            undefined,
            expect.objectContaining({ title: 'PR Tracker Error' }),
            false,
            expect.anything()
        );
    }
);

it('drains a superseded user lookup, persists its limit and gates both manual and automatic callers', async () => {
    const pending = Promise.withResolvers<Response>();
    const requests = installFetch(() => pending.promise);
    const first = checkPullRequests();
    await vi.waitFor(() => expect(requests).toHaveBeenCalledOnce());
    const next = checkPullRequests(true, 'is:pr is:closed');
    await vi.waitFor(() => expect(encryptAppData).toHaveBeenCalledOnce());
    pending.resolve(
        jsonResponse({}, 403, {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': 'invalid',
        })
    );
    await Promise.all([first, next]);
    expect(fixture.local[GITHUB_RATE_LIMIT_COOLDOWN_KEY]).toMatchObject({
        classification: 'primary',
        deadlineSource: 'primary-fallback',
    });
    expect(browser.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
            type: 'SHOW_ERROR',
            message: expect.stringContaining('rate limited until'),
        })
    );
    expect(createNotification).not.toHaveBeenCalled();
    await checkPullRequests();
    await checkPullRequests(true);
    expect(requests).toHaveBeenCalledOnce();
    expect(setBadgeText).not.toHaveBeenCalled();
});

function session() {
    return {
        signal: new AbortController().signal,
        isValid: () => true,
        requests: new GitHubRequests(),
    };
}

it('blocks sibling discovery pagination and keeps the longest deadline across failed searches', async () => {
    const context = session();
    const peer = Promise.withResolvers<Response>();
    const calls = installFetch((url) => {
        const query = new URL(url).searchParams.get('q')!;
        if (query.includes('author:'))
            return jsonResponse({}, 429, { 'retry-after': '60' });
        if (query.includes('reviewed-by:'))
            return jsonResponse({}, 429, { 'retry-after': '300' });
        return peer.promise;
    });
    const notify = createNotificationMock();
    const start = Date.now();
    const result = fetchPullRequests(TOKEN, USER, undefined, notify, context);
    await vi.waitFor(() =>
        expect(context.requests.cooldown?.nextAllowedAt).toBeGreaterThanOrEqual(
            start + 300_000
        )
    );
    peer.resolve(
        searchResponse(
            Array.from({ length: 100 }, () => searchItem(1)),
            { total_count: 101 }
        )
    );
    expect(await result).toEqual({
        status: 'interrupted',
        rateLimit: context.requests.cooldown,
    });
    expect(calls).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenCalledOnce();
});

it.each(['review', 'review page 2', 'checks', 'checks page 2', 'status'])(
    'stops dependent requests and queued PRs on a %s limit',
    async (endpoint) => {
        const context = session();
        const release = Promise.withResolvers<void>();
        const calls = installFetch(async (url) => {
            if (url.includes('/search/'))
                return searchResponse([1, 2, 3, 4, 5, 6].map(searchItem));
            if (/\/pulls\/\d+$/.test(url)) {
                const id = Number(url.split('/').at(-1));
                if (id !== 1) await release.promise;
                return jsonResponse(prDetail(id));
            }
            const limited = () =>
                jsonResponse({ message: 'secondary rate limit' }, 403, {
                    'retry-after': '90',
                });
            if (url.includes('/reviews')) {
                if (endpoint === 'review' || url.includes('page=2'))
                    return limited();
                // For CI limits, hold the sibling review's next page until detection.
                if (endpoint !== 'review page 2') await release.promise;
                return jsonResponse([], 200, {
                    link: `<${prUrl(1)}/reviews?per_page=100&page=2>; rel="next"`,
                });
            }
            if (
                url.endsWith('/status') ||
                endpoint === 'checks' ||
                url.includes('page=2')
            )
                return limited();
            if (endpoint === 'checks page 2')
                return jsonResponse({
                    total_count: 101,
                    check_runs: Array.from({ length: 100 }, (_, id) => ({
                        id,
                        status: 'queued',
                        conclusion: null,
                    })),
                });
            if (endpoint !== 'status') await release.promise;
            return jsonResponse({ total_count: 0, check_runs: [] });
        });
        const notify = createNotificationMock();
        const result = fetchPullRequests(TOKEN, USER, 'is:pr', notify, context);
        await vi.waitFor(() => expect(context.requests.stopped).toBe(true));
        const dispatched = calls.mock.calls.length;
        release.resolve();
        expect(await result).toEqual({
            status: 'interrupted',
            rateLimit: expect.objectContaining({ classification: 'secondary' }),
        });
        expect(calls).toHaveBeenCalledTimes(dispatched);
        expect(context.requests.counts).toMatchObject({
            detail: 4,
            reviews: endpoint === 'review page 2' ? 2 : 1,
            checks: endpoint === 'checks page 2' ? 2 : 1,
            status: endpoint === 'status' ? 1 : 0,
        });
        expect(context.requests.completed).toBe(4);
        expect(context.requests.unstarted).toBe(2);
        expect(notify).toHaveBeenCalledOnce();
    }
);

it('keeps every validated identity when the last detail settles after a limit, without starting dependent requests', async () => {
    const context = session();
    const last = Promise.withResolvers<Response>();
    const calls = installFetch((url) => {
        if (url.includes('/search/'))
            return searchResponse([searchItem(1), searchItem(2)]);
        if (url === prUrl(1)) return jsonResponse(prDetail(1));
        if (url === prUrl(2)) return last.promise;
        if (url.includes('/reviews')) return jsonResponse({}, 429);
        throw new TypeError('network failure');
    });
    const notify = createNotificationMock();
    const result = fetchPullRequests(TOKEN, USER, 'is:pr', notify, context);
    await vi.waitFor(() => expect(context.requests.stopped).toBe(true));
    last.resolve(jsonResponse(prDetail(2)));
    expect(await result).toMatchObject({
        status: 'success',
        pullRequests: [
            { id: 1, review_status: 'pending', ci_status: 'unknown' },
            { id: 2, review_status: 'pending', ci_status: 'unknown' },
        ],
        rateLimit: { classification: 'generic' },
    });
    expect(calls).toHaveBeenCalledTimes(5);
    expect(notify).not.toHaveBeenCalled();
});

it('continues the full pool for ordinary 403s without recording a cooldown', async () => {
    const context = session();
    const notify = createNotificationMock();
    const calls = installFetch((url) => {
        if (url.includes('/search/'))
            return searchResponse([1, 2, 3, 4, 5, 6].map(searchItem));
        if (/\/pulls\/\d+$/.test(url))
            return jsonResponse(prDetail(Number(url.split('/').at(-1))));
        return jsonResponse({ message: 'Forbidden' }, 403, {
            'x-ratelimit-remaining': '100',
        });
    });
    const result = await fetchPullRequests(
        TOKEN,
        USER,
        'is:pr',
        notify,
        context
    );
    expect(result.status).toBe('success');
    if (result.status !== 'success')
        throw new Error('Expected complete coverage');
    expect(
        result.pullRequests.map((pr) => [pr.review_status, pr.ci_status])
    ).toEqual(Array(6).fill(['pending', 'unknown']));
    expect(result.rateLimit).toBeUndefined();
    expect(context.requests.stopped).toBe(false);
    expect(calls).toHaveBeenCalledTimes(19);
    expect(notify).not.toHaveBeenCalled();
});
