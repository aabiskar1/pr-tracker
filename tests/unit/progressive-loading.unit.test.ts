import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import browser from 'webextension-polyfill';
import {
    connectPreview,
    previewPortName,
} from '../../src/background/refreshPreview';
import { GITHUB_RATE_LIMIT_COOLDOWN_KEY } from '../../src/background/githubRateLimit';
import type { PreviewMessage } from '../../src/refreshPreview';
import type { AppData } from '../../src/types';
import {
    activatePullRequestSession,
    checkPullRequests,
    invalidatePullRequestSession,
} from '../../src/background/prManager';
import { state } from '../../src/background/state';
import {
    createNotification,
    setBadgeText,
} from '../../src/background/notifications';
import { encryptAppData } from '../../src/services/secureStorage';
import {
    USER,
    TOKEN,
    installFetch,
    jsonResponse,
    prDetail,
    searchItem,
    searchResponse,
    queryFromSearchUrl,
} from './api-test-helpers';

const fixture = vi.hoisted(() => ({
    data: {} as AppData,
    saveCache: vi.fn(async () => 1),
    local: {} as Record<string, unknown>,
}));
vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {
            id: 'extension',
            getURL: (path: string) => 'chrome-extension://extension/' + path,
            sendMessage: vi.fn(async () => undefined),
        },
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
    decryptHiddenPrIds: async () => [],
    encryptAppData: vi.fn(
        async (data: AppData, _password: string, guard: () => void) => {
            guard();
            fixture.data = structuredClone(data);
        }
    ),
    createDetailCacheCipher: async () => ({
        load: async () => null,
        save: fixture.saveCache,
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
    state.lastNewPRNotificationTime = 0;
    fixture.local = {};
    fixture.data = {
        pullRequests: [],
        oldPullRequests: [],
        pendingNotificationPullRequestIds: [],
        lastUpdated: '2026-06-01T10:00:00.000Z',
        preferences: { customQuery: 'is:pr' },
    };
    for (const level of ['log', 'debug', 'error'] as const)
        vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
    invalidatePullRequestSession();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

function listen() {
    const sent: PreviewMessage[] = [];
    const first = Promise.withResolvers<void>();
    const disconnected = new Set<(port: browser.Runtime.Port) => void>();
    const port = {
        name: previewPortName(),
        sender: {
            id: browser.runtime.id,
            url: browser.runtime.getURL('popup.html'),
        },
        postMessage(message: PreviewMessage) {
            sent.push(message);
            if (message.type === 'cards') first.resolve();
        },
        onDisconnect: {
            addListener: (fn: (port: browser.Runtime.Port) => void) =>
                disconnected.add(fn),
            removeListener: (fn: (port: browser.Runtime.Port) => void) =>
                disconnected.delete(fn),
        },
        disconnect: vi.fn(() => disconnected.forEach((fn) => fn(port))),
    } as unknown as browser.Runtime.Port;
    connectPreview(port);
    const batches = () => sent.filter((msg) => msg.type === 'cards');
    const cards = () => batches().flatMap((msg) => msg.cards);
    return { sent, cards, batches, port, first: first.promise };
}

it('opens no preview for invalid submissions or a saved issue search', async () => {
    const popup = listen();
    const fetch = installFetch(() => jsonResponse({}, 500));
    await checkPullRequests(true, 'abcd');
    fixture.data.preferences!.customQuery = 'is:issue';
    await checkPullRequests();
    expect(popup.sent).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
});

const passing = () =>
    jsonResponse({
        total_count: 1,
        check_runs: [{ id: 1, status: 'completed', conclusion: 'success' }],
    });

function respond(url: string, ids: number[]) {
    if (url.endsWith('/user')) return jsonResponse(USER);
    if (url.includes('/search/issues')) {
        const query = queryFromSearchUrl(url);
        const source = [
            'author:',
            'review-requested:',
            'reviewed-by:',
        ].findIndex((part) => query.includes(part));
        const matches =
            source < 0 ? ids : ids.filter((_, i) => i % 3 === source);
        const start = (Number(new URL(url).searchParams.get('page')) - 1) * 100;
        return searchResponse(
            matches.slice(start, start + 100).map(searchItem),
            { total_count: matches.length }
        );
    }
    if (url.includes('/reviews'))
        return jsonResponse([{ user: { id: 3 }, state: 'APPROVED' }]);
    if (url.includes('/check-runs')) return passing();
    return jsonResponse(prDetail(Number(url.split('/').at(-1))), 200, {
        etag: '"v1"',
    });
}

// Fake time only models GETs. Real browser timings include hydration and rendering.
it.each([
    [20, 62, 400, 1200],
    [40, 122, 400, 2200],
    [100, 302, 400, 5200],
    [250, 754, 600, 13000],
    [500, 1506, 800, 25600],
    [1000, 3011, 1300, 51100],
    [40, 124, 400, 2200],
])(
    'schedules %i PRs in %i requests',
    async (count, budget, first, complete) => {
        vi.useFakeTimers();
        const ids = Array.from({ length: count }, (_, i) => i + 1);
        if (budget === 124) delete fixture.data.preferences!.customQuery;
        const start = Date.now();
        const searchStarted = Promise.withResolvers<void>();
        let firstCheck: number | undefined;
        const requests = installFetch(async (url) => {
            if (url.includes('/search/issues')) searchStarted.resolve();
            await new Promise((resolve) => setTimeout(resolve, 100));
            if (url.includes('/check-runs')) firstCheck ??= Date.now() - start;
            return respond(url, ids);
        });

        const popup = listen();
        let firstDelivery: number | undefined;
        void popup.first.then(() => {
            firstDelivery = Date.now() - start;
        });
        const refresh = checkPullRequests();
        // Cache scoping uses native Web Crypto between user lookup and discovery.
        await vi.advanceTimersByTimeAsync(100);
        await searchStarted.promise;
        await vi.runAllTimersAsync();
        await refresh;

        expect(firstCheck).toBe(first);
        expect(firstDelivery).toBe(first);
        expect(popup.batches()[0].cards).toHaveLength(1);
        let offset = 0;
        for (const batch of popup.batches()) {
            expect(batch.offset).toBe(offset);
            offset += batch.cards.length;
        }
        expect(new Set(popup.cards().map((pr) => pr.id)).size).toBe(offset);
        expect(offset).toBeLessThanOrEqual(count);
        expect(popup.batches().length).toBeLessThan(count / 3);
        expect(popup.sent.at(-1)).toMatchObject({
            type: 'end',
            committed: true,
        });
        expect(vi.getTimerCount()).toBe(0);
        expect(Date.now() - start).toBe(complete);
        expect(requests).toHaveBeenCalledTimes(budget);
        expect(encryptAppData).toHaveBeenCalledOnce();
        expect(fixture.data.pullRequests).toHaveLength(count);
        expect(fixture.data.lastSuccessfulRefreshAt).toBe(
            new Date(start + complete).toISOString()
        );
        expect(fixture.saveCache).toHaveBeenCalledOnce();
        expect(setBadgeText).toHaveBeenCalledExactlyOnceWith(String(count));
        expect(createNotification).not.toHaveBeenCalled();
        expect(browser.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({
            type: 'DATA_UPDATED',
            timestamp: start + complete,
        });
    }
);

it('delivers later PRs while the first check is held, then commits in discovery order', async () => {
    const release = Promise.withResolvers<void>();
    const requests = installFetch(async (url) => {
        if (url.includes('/sha-1/check-runs')) await release.promise;
        if (url.endsWith('/pulls/2'))
            return jsonResponse(prDetail(2, { state: 'closed', merged: true }));
        return respond(url, [1, 2]);
    });
    // An empty successful baseline makes both PRs eligible, but only on commit.
    fixture.data.lastSuccessfulRefreshAt = fixture.data.lastUpdated;
    const original = structuredClone(fixture.data);
    const popup = listen();
    const refresh = checkPullRequests();
    expect(checkPullRequests(true)).toBe(refresh);
    await popup.first;
    expect(popup.cards()).toMatchObject([
        {
            id: 2,
            state: 'closed',
            review_status: 'approved',
            ci_status: 'passing',
        },
    ]);
    expect(fixture.data).toEqual(original);
    expect(encryptAppData).not.toHaveBeenCalled();
    expect(fixture.saveCache).not.toHaveBeenCalled();
    expect(setBadgeText).not.toHaveBeenCalled();
    expect(createNotification).not.toHaveBeenCalled();
    expect(browser.runtime.sendMessage).not.toHaveBeenCalled();

    release.resolve();
    await refresh;
    expect(fixture.data.pullRequests.map((pr) => pr.id)).toEqual([1, 2]);
    expect(fixture.data.oldPullRequests).toEqual(fixture.data.pullRequests);
    expect(fixture.data.pendingNotificationPullRequestIds).toEqual([]);
    expect(createNotification).toHaveBeenCalledOnce();
    expect(vi.mocked(createNotification).mock.calls[0][1].message).toContain(
        '2 new pull requests'
    );
    expect(requests).toHaveBeenCalledTimes(8);
});

it('merges default discovery sources, excludes closed PRs and sends each canonical ID once', async () => {
    delete fixture.data.preferences!.customQuery;
    const release = Promise.withResolvers<void>();
    const last = Promise.withResolvers<void>();
    const requests = installFetch(async (url) => {
        if (url.includes('/search/issues'))
            return searchResponse([1, 2, 3, 4, 5, 6, 7, 8].map(searchItem));
        if (url.endsWith('/pulls/1'))
            return jsonResponse(prDetail(1, { state: 'closed' }));
        if (/\/pulls\/[3-7]$/.test(url)) return jsonResponse(prDetail(2));
        if (url.endsWith('/pulls/8')) {
            last.resolve();
            await release.promise;
        }
        return respond(url, []);
    });
    const refresh = checkPullRequests();
    await last.promise;
    const popup = listen();
    expect(popup.cards()).toMatchObject([
        {
            id: 2,
            discoverySources: ['authored', 'review-requested', 'reviewed'],
        },
    ]);
    release.resolve();
    await refresh;
    expect(fixture.data.pullRequests.map((pr) => pr.id)).toEqual([2, 8]);
    expect(requests).toHaveBeenCalledTimes(4 + 8 * 3);
});

it.each([503, 429])(
    'uses the same optional fallbacks for a complete preview and commit after HTTP %i',
    async (status) => {
        const popup = listen();
        installFetch((url) => {
            if (url.includes('/reviews') || url.includes('/check-runs'))
                return jsonResponse({}, status, { 'Retry-After': '60' });
            return respond(url, [1]);
        });
        await checkPullRequests();
        expect(popup.cards()).toMatchObject([
            { id: 1, review_status: 'pending', ci_status: 'unknown' },
        ]);
        expect(fixture.data.pullRequests).toEqual(popup.cards());
        expect(popup.sent.at(-1)).toMatchObject({
            type: 'end',
            committed: true,
        });
        expect(Boolean(fixture.local[GITHUB_RATE_LIMIT_COOLDOWN_KEY])).toBe(
            status === 429
        );
    }
);

it('publishes a genuine empty search without preview cards', async () => {
    const popup = listen();
    installFetch((url) => respond(url, []));
    await checkPullRequests();
    expect(popup.cards()).toEqual([]);
    expect(popup.sent.at(-1)).toMatchObject({ type: 'end', committed: true });
    expect(fixture.data.lastSuccessfulRefreshAt).toBeTruthy();
    expect(fixture.data.oldPullRequests).toEqual([]);
    expect(setBadgeText).toHaveBeenCalledExactlyOnceWith('');
});

it.each(['required detail', 'invalid detail', 'rate limit', 'storage'])(
    'discards previews on failure (%s)',
    async (failure) => {
        const popup = listen();
        fixture.data.lastSuccessfulRefreshAt = fixture.data.lastUpdated;
        fixture.data.pendingNotificationPullRequestIds = [42];
        const original = structuredClone(fixture.data);
        const ids = Array.from({ length: 100 }, (_, i) => i + 1);
        if (failure === 'storage')
            vi.mocked(encryptAppData).mockRejectedValueOnce(
                new Error('write failed')
            );
        const requests = installFetch((url) => {
            if (url.endsWith('/pulls/5')) {
                if (failure === 'required detail') return jsonResponse({}, 503);
                if (failure === 'invalid detail')
                    return jsonResponse({ id: 5 });
                if (failure === 'rate limit')
                    return jsonResponse({}, 429, { 'Retry-After': '60' });
            }
            return respond(url, ids);
        });
        await checkPullRequests();
        expect(popup.cards()[0].id).toBe(1);
        expect(popup.sent.at(-1)).toMatchObject({
            type: 'end',
            committed: false,
        });
        expect(fixture.data).toEqual(original);
        expect(setBadgeText).not.toHaveBeenCalled();
        expect(fixture.saveCache).not.toHaveBeenCalled();
        expect(browser.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ type: 'SHOW_ERROR' })
        );
        expect(
            vi
                .mocked(createNotification)
                .mock.calls.map(([, options]) => options.title)
        ).not.toContain('New Pull Requests');
        if (failure === 'rate limit') {
            expect(fixture.local[GITHUB_RATE_LIMIT_COOLDOWN_KEY]).toBeDefined();
            expect(requests.mock.calls.length).toBeLessThanOrEqual(18);
            const count = requests.mock.calls.length;
            await checkPullRequests(true);
            expect(requests).toHaveBeenCalledTimes(count);
        }
    }
);

it('retires queued cards synchronously across A → B → A while old workers finish late', async () => {
    vi.useFakeTimers();
    const popup = listen();
    const release = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    let searchCount = 0;
    installFetch(async (url) => {
        if (url.includes('/search/issues')) searchCount++;
        if (url.endsWith('/pulls/6')) {
            held.resolve();
            await release.promise;
        }
        return respond(url, searchCount === 1 ? [1, 2, 3, 4, 5, 6] : [9]);
    });
    const original = checkPullRequests();
    await held.promise;
    expect(popup.cards().map((pr) => pr.id)).toEqual([1]);
    const b = checkPullRequests(true, 'is:pr org:other');
    const latest = checkPullRequests(true, 'is:pr');
    const starts = popup.sent.filter((msg) => msg.type === 'start');
    expect(starts.map((msg) => msg.query)).toEqual([
        'is:pr',
        'is:pr org:other',
        'is:pr',
    ]);
    await vi.runAllTimersAsync();
    expect(popup.sent.at(-1)).toEqual(starts[2]);
    release.resolve();
    await Promise.all([original, b, latest]);
    expect(
        popup.batches().map((msg) => [msg.id, msg.cards.map((pr) => pr.id)])
    ).toEqual([
        [starts[0].id, [1]],
        [starts[2].id, [9]],
    ]);
    expect(popup.sent.filter((msg) => msg.type === 'end')).toEqual([
        { type: 'end', id: starts[2].id, committed: true },
    ]);
    expect(searchCount).toBe(2);
    expect(fixture.data.oldPullRequests).toMatchObject([{ id: 9 }]);
    expect(setBadgeText).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
});

it('disconnects old subscribers on session invalidation even when a request is still in flight', async () => {
    const popup = listen();
    const release = Promise.withResolvers<void>();
    installFetch(async (url) => {
        if (url.includes('/sha-2/check-runs')) await release.promise;
        return respond(url, [1, 2]);
    });
    const original = checkPullRequests();
    await popup.first;
    invalidatePullRequestSession();
    expect(popup.port.disconnect).toHaveBeenCalledOnce();
    expect(listen().port.disconnect).toHaveBeenCalledOnce();
    activatePullRequestSession();
    state.sessionPassword = 'other';
    const reopened = listen();
    installFetch((url) => respond(url, [3]));
    await checkPullRequests();
    release.resolve();
    await original;
    expect(popup.cards().map((pr) => pr.id)).toEqual([1]);
    expect(reopened.cards().map((pr) => pr.id)).toEqual([3]);
    expect(fixture.data.pullRequests).toMatchObject([{ id: 3 }]);
    expect(encryptAppData).toHaveBeenCalledOnce();
    expect(setBadgeText).toHaveBeenCalledOnce();
});

it('keeps a populated cache intact across default and explicit queries', async () => {
    installFetch((url) => respond(url, [1]));
    await checkPullRequests();
    const popup = listen();
    installFetch((url) => respond(url, [2]));
    await checkPullRequests(true, null);
    await checkPullRequests(true, 'is:pr org:acme');
    expect(popup.cards()).toEqual([]);
    expect(fixture.data.pullRequests).toMatchObject([{ id: 2 }]);
    expect(createNotification).not.toHaveBeenCalled();
});

it('cancels the batch timer on disconnect and replays completed cards only to a new popup', async () => {
    vi.useFakeTimers();
    const original = listen();
    const release = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const requests = installFetch(async (url) => {
        if (url.endsWith('/pulls/8')) {
            held.resolve();
            await release.promise;
        }
        return respond(url, [1, 2, 3, 4, 5, 6, 7, 8]);
    });
    const refresh = checkPullRequests();
    await held.promise;
    expect(vi.getTimerCount()).toBe(1);
    original.port.disconnect();
    expect(vi.getTimerCount()).toBe(0);
    const reopened = listen();
    expect(reopened.cards().length).toBeGreaterThan(1);
    expect(reopened.batches()).toHaveLength(1);
    expect(checkPullRequests()).toBe(refresh);
    release.resolve();
    await refresh;
    expect(original.sent).toHaveLength(2);
    expect(reopened.sent.at(-1)).toMatchObject({
        type: 'end',
        committed: true,
    });
    expect(requests).toHaveBeenCalledTimes(26);
    expect(fixture.data.pullRequests).toHaveLength(8);
});
