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
    cancelRefresh,
    resolveSearchHold,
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
    [101, 306, 500, 5500],
    [250, 754, 600, 13000],
    [500, 1506, 800, 25600],
    [1000, 3011, 1300, 51100],
    [40, 124, 400, 2200],
])(
    'schedules %i PRs in %i requests',
    async (count, budget, first, complete) => {
        vi.useFakeTimers();
        const ids = Array.from({ length: count }, (_, i) => i + 1);
        if (count > 100) fixture.data.preferences!.largeSearchAccepted = true;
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

it.each([0, 1, 99, 100, 101, 250, 500, 1000, 1001])(
    'gates a previously saved %i-result search on its first page',
    async (count) => {
        const ids = Array.from({ length: count }, (_, i) => i + 1);
        const requests = installFetch((url) => respond(url, ids));
        const popup = listen();
        const before = structuredClone(fixture.data);
        await checkPullRequests();
        if (count <= 100) {
            expect(fixture.data.pullRequests).toHaveLength(count);
            expect(requests).toHaveBeenCalledTimes(2 + count * 3);
            expect(fixture.data.preferences?.searchHold).toBeUndefined();
            return;
        }
        expect(requests).toHaveBeenCalledTimes(2);
        const hold = fixture.data.preferences!.searchHold!;
        expect(hold).toEqual({ id: expect.any(String), matches: count });
        expect(fixture.data).toEqual({
            ...before,
            preferences: { ...before.preferences, searchHold: hold },
        });
        expect(popup.cards()).toEqual([]);
        await checkPullRequests(false, undefined, Date.now());
        expect(requests).toHaveBeenCalledTimes(2);
        expect(encryptAppData).toHaveBeenCalledOnce();
        expect(setBadgeText).not.toHaveBeenCalled();
        expect(createNotification).not.toHaveBeenCalled();
    }
);

const broad = Array.from({ length: 101 }, (_, i) => i + 1);
const activeId = (popup: ReturnType<typeof listen>) =>
    popup.sent.findLast((message) => message.type === 'start')!.id;

it('can cancel an explicit selection even before any request or preference write', async () => {
    const popup = listen();
    const requests = installFetch((url) => respond(url, broad));
    const refresh = checkPullRequests(true, 'is:pr abcd');
    const cancel = cancelRefresh(popup.port.name, activeId(popup));
    await refresh;
    expect(await cancel).toBe(true);
    expect(fixture.data.preferences).toMatchObject({
        customQuery: 'is:pr abcd',
        searchHold: { id: expect.any(String) },
    });
    expect(requests).not.toHaveBeenCalled();
    expect(encryptAppData).toHaveBeenCalledOnce();
});

it.each(['/user', 'page=1', 'page=2', '/pulls/1', '/reviews', '/check-runs'])(
    'revokes ownership immediately at %s, even with two popups and uncooperative fetch',
    async (stage) => {
        fixture.data.preferences!.largeSearchAccepted = true;
        fixture.data.pendingNotificationPullRequestIds = [42];
        fixture.data.lastSuccessfulRefreshAt = fixture.data.lastUpdated;
        const before = structuredClone(fixture.data);
        const held = Promise.withResolvers<AbortSignal>();
        const release = Promise.withResolvers<void>();
        const requests = installFetch(async (url, init) => {
            if (url.includes(stage)) {
                held.resolve(init!.signal!);
                await release.promise;
            }
            return respond(url, broad);
        });
        const a = listen();
        const refresh = checkPullRequests(false, undefined, Date.now());
        const signal = await held.promise;
        const b = listen();
        const id = activeId(a);
        expect(activeId(b)).toBe(id);
        const count = requests.mock.calls.length;
        expect(await cancelRefresh('old session', id)).toBe(false);
        const cancelled = cancelRefresh(b.port.name, id);
        expect(signal.aborted).toBe(true);
        expect(state.isCheckingPRs).toBe(false);
        expect(await cancelRefresh(a.port.name, id)).toBe(false);
        await refresh;
        expect(await cancelled).toBe(true);
        for (const popup of [a, b])
            expect(popup.sent.at(-1)).toEqual({
                type: 'end',
                id,
                committed: false,
            });
        release.resolve();
        await checkPullRequests(false, undefined, Date.now());
        expect(requests).toHaveBeenCalledTimes(count);
        expect(fixture.data).toEqual({
            ...before,
            preferences: {
                ...before.preferences,
                searchHold: { id: expect.any(String) },
            },
        });
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
        expect(createNotification).not.toHaveBeenCalled();
        expect(setBadgeText).not.toHaveBeenCalled();
        expect(fixture.saveCache).not.toHaveBeenCalled();
        expect(state.polling).toBeUndefined();
    }
);

it.each([true, false])(
    'draws the cancellation boundary at storage dispatch (already dispatched %s)',
    async (dispatched) => {
        const reached = Promise.withResolvers<void>(),
            release = Promise.withResolvers<void>();
        const popup = listen();
        vi.mocked(encryptAppData).mockImplementationOnce(
            async (data, _password, guard) => {
                if (dispatched) guard?.();
                reached.resolve();
                await release.promise;
                if (!dispatched) guard?.();
                fixture.data = structuredClone(data as AppData);
            }
        );
        installFetch((url) => respond(url, [1]));
        const refresh = checkPullRequests();
        await reached.promise;
        const id = activeId(popup);
        const cancelled = cancelRefresh(popup.port.name, id);
        release.resolve();
        await refresh;
        expect(await cancelled).toBe(!dispatched);
        expect(await cancelRefresh(popup.port.name, id)).toBe(false);
        expect(fixture.data.pullRequests).toHaveLength(dispatched ? 1 : 0);
        expect(setBadgeText).toHaveBeenCalledTimes(dispatched ? 1 : 0);
        expect(!!fixture.data.lastSuccessfulRefreshAt).toBe(dispatched);
    }
);

it.each([false, true])(
    'allows immediate default replacement with a fresh signal and respects late cooldown (%s)',
    async (limited) => {
        const reached = Promise.withResolvers<AbortSignal>(),
            release = Promise.withResolvers<void>();
        const popup = listen();
        let first = true;
        const requests = installFetch(async (url, init) => {
            if (first) {
                first = false;
                reached.resolve(init!.signal!);
                await release.promise;
                if (limited)
                    return jsonResponse({}, 429, { 'Retry-After': '120' });
            }
            return respond(url, [1]);
        });
        const initial = checkPullRequests();
        const old = await reached.promise;
        const id = activeId(popup);
        const cancelled = cancelRefresh(popup.port.name, id);
        const reset = checkPullRequests(true, null);
        expect(await cancelRefresh(popup.port.name, id)).toBe(false);
        expect(old.aborted).toBe(true);
        await initial;
        expect(requests).toHaveBeenCalledOnce();
        release.resolve();
        await Promise.all([cancelled, reset]);
        expect(fixture.data.preferences?.customQuery).toBeUndefined();
        expect(fixture.data.preferences?.searchHold).toBeUndefined();
        if (limited) {
            expect(requests).toHaveBeenCalledOnce();
            expect(fixture.local[GITHUB_RATE_LIMIT_COOLDOWN_KEY]).toBeDefined();
        } else {
            expect(requests.mock.calls[1][1]?.signal).not.toBe(old);
            expect(requests.mock.calls[1][1]?.signal?.aborted).toBe(false);
            expect(fixture.data.pullRequests).toHaveLength(1);
        }
    }
);

it('cancels the default refresh without pausing future manual or scheduled checks', async () => {
    delete fixture.data.preferences!.customQuery;
    const popup = listen();
    const initial = checkPullRequests(true, null);
    const fetch = installFetch((url) => respond(url, [1]));
    await cancelRefresh(popup.port.name, activeId(popup));
    await initial;
    expect(fixture.data.preferences).toEqual({});
    await checkPullRequests(true);
    await checkPullRequests(false, undefined, Date.now());
    expect(fetch).toHaveBeenCalledTimes(14);
});

it.each(['immediate', 'expired', 'restarted'])(
    'claims a confirmation once with %s discovery',
    async (mode) => {
        const requests = installFetch((url) => respond(url, broad));
        const port = previewPortName();
        await checkPullRequests();
        const id = fixture.data.preferences!.searchHold!.id;
        if (mode === 'expired')
            vi.spyOn(performance, 'now').mockReturnValue(
                performance.now() + 65_000
            );
        if (mode === 'restarted') {
            invalidatePullRequestSession();
            activatePullRequestSession();
            expect(await resolveSearchHold(port, id, 'continue')).toBe(false);
            await checkPullRequests();
        }
        expect(requests).toHaveBeenCalledTimes(2);
        const current = previewPortName();
        expect(await resolveSearchHold(current, id, 'resume')).toBe(false);
        expect(await resolveSearchHold(current, id, 'continue')).toBe(true);
        expect(requests).toHaveBeenCalledTimes(
            mode === 'immediate' ? 306 : 308
        );
        expect(fixture.data.pullRequests).toHaveLength(101);
        expect(fixture.data.preferences).toEqual({
            customQuery: 'is:pr',
            largeSearchAccepted: true,
        });
        expect(await resolveSearchHold(current, id, 'continue')).toBe(false);
        requests.mockClear();
        await checkPullRequests(true, '  is:pr ');
        await checkPullRequests(false, undefined, Date.now());
        expect(requests).toHaveBeenCalledTimes(306);
        await checkPullRequests(true, 'is:pr new');
        expect(fixture.data.preferences?.largeSearchAccepted).toBeUndefined();
        expect(fixture.data.preferences?.searchHold?.matches).toBe(101);
        expect(requests).toHaveBeenCalledTimes(308);
        expect(await resolveSearchHold(current, id, 'continue')).toBe(false);
    }
);

it('keeps a declined selection paused through restoration, then asks again on explicit resume', async () => {
    const requests = installFetch((url) => respond(url, broad));
    await checkPullRequests();
    const id = fixture.data.preferences!.searchHold!.id;
    await resolveSearchHold(previewPortName(), id, 'pause');
    invalidatePullRequestSession();
    activatePullRequestSession();
    await checkPullRequests();
    await checkPullRequests(true);
    await checkPullRequests(false, undefined, Date.now());
    expect(requests).toHaveBeenCalledTimes(2);
    expect(await resolveSearchHold(previewPortName(), id, 'continue')).toBe(
        false
    );
    const paused = fixture.data.preferences!.searchHold!;
    expect(paused.matches).toBeUndefined();
    await resolveSearchHold(previewPortName(), paused.id, 'resume');
    expect(requests).toHaveBeenCalledTimes(4);
    expect(fixture.data.preferences!.searchHold?.matches).toBe(101);
});

it('batches cached progress by deduplicated URL and skips failures and duplicate IDs', async () => {
    vi.useFakeTimers();
    fixture.data.pullRequests = [{ id: 42 }] as AppData['pullRequests'];
    const popup = listen();
    const reached = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
    installFetch(async (url) => {
        if (url.includes('/search/issues'))
            return searchResponse([1, 1, 2, 3, 4, 5, 6].map(searchItem));
        if (url.endsWith('/pulls/2')) return jsonResponse(prDetail(1));
        if (url.endsWith('/pulls/3')) return jsonResponse({}, 503);
        if (url.endsWith('/pulls/6')) {
            reached.resolve();
            await release.promise;
        }
        return respond(url, []);
    });
    const refresh = checkPullRequests();
    await reached.promise;
    await vi.advanceTimersByTimeAsync(250);
    expect(popup.cards()).toEqual([]);
    const progress = { stage: 'load', completed: 3, total: 6 };
    expect(popup.sent.filter((m) => m.type === 'progress')).toMatchObject([
        { progress },
    ]);
    expect(listen().sent).toMatchObject([{ type: 'start', progress }]);
    release.resolve();
    await refresh;
    expect(popup.sent.at(-1)).toMatchObject({ type: 'end', committed: false });
    expect(fixture.data.pullRequests).toEqual([{ id: 42 }]);
});

it('counts raw pages during discovery and only batches completed work, including optional fallbacks', async () => {
    vi.useFakeTimers();
    fixture.data.preferences!.largeSearchAccepted = true;
    const popup = listen();
    const reached = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
    installFetch(async (url) => {
        if (url.endsWith('page=2')) {
            reached.resolve();
            await release.promise;
        }
        if (url.includes('check-runs')) return jsonResponse({}, 503);
        return respond(url, broad);
    });
    const refresh = checkPullRequests();
    await reached.promise;
    await vi.advanceTimersByTimeAsync(250);
    expect(popup.sent.at(-1)).toMatchObject({
        progress: { stage: 'search', received: 100 },
    });
    release.resolve();
    await refresh;
    expect(popup.sent[2]).toMatchObject({
        progress: { stage: 'load', completed: 1, total: 101 },
    });
    expect(popup.cards()[0].ci_status).toBe('unknown');
    expect(popup.sent.at(-2)).toMatchObject({ progress: { stage: 'finish' } });
    expect(popup.sent.length).toBeLessThan(7);
});

it('serialises an alarm racing a cancellation write and preserves the pause across a restart', async () => {
    const reached = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
    vi.mocked(encryptAppData).mockImplementationOnce(
        async (data, _password, guard) => {
            reached.resolve();
            await release.promise;
            guard?.();
            fixture.data = structuredClone(data as AppData);
        }
    );
    const popup = listen();
    const requests = installFetch((url) => respond(url, [1]));
    const initial = checkPullRequests(true, 'is:pr');
    const cancel = cancelRefresh(popup.port.name, activeId(popup));
    await reached.promise;
    const alarm = checkPullRequests(false, undefined, Date.now());
    await new Promise((resolve) => setImmediate(resolve));
    expect(requests).not.toHaveBeenCalled();
    release.resolve();
    await Promise.all([initial, cancel, alarm]);
    invalidatePullRequestSession();
    activatePullRequestSession();
    await checkPullRequests();
    expect(requests).not.toHaveBeenCalled();
    expect(fixture.data.preferences?.searchHold?.id).toBeTruthy();
});

it('retains the default selection when cancellation beats the Reset preference write', async () => {
    fixture.data.preferences!.largeSearchAccepted = true;
    const requests = installFetch((url) => respond(url, [1]));
    const popup = listen();
    const reset = checkPullRequests(true, null);
    await cancelRefresh(popup.port.name, activeId(popup));
    await reset;
    expect(fixture.data.preferences).toEqual({});
    expect(fixture.data.snapshotQuery).toBe('is:pr');
    expect(requests).not.toHaveBeenCalled();
});
