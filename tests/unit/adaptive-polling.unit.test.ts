import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import browser from 'webextension-polyfill';
import { previewPortName } from '../../src/background/refreshPreview';
import { setupAlarms } from '../../src/background/alarms';
import { constants, state } from '../../src/background/state';
import {
    activatePullRequestSession,
    checkPullRequests,
    invalidatePullRequestSession,
    resolveSearchHold,
} from '../../src/background/prManager';
import {
    POLLING_KEY,
    restorePolling,
} from '../../src/background/pollingSchedule';
import { GITHUB_RATE_LIMIT_COOLDOWN_KEY } from '../../src/background/githubRateLimit';
import {
    createNotification,
    setBadgeText,
} from '../../src/background/notifications';
import {
    decryptAppData,
    encryptAppData,
} from '../../src/services/secureStorage';
import type { AppData } from '../../src/types';
import {
    installFetch,
    jsonResponse,
    prDetail,
    searchItem,
    searchResponse,
    USER,
    TOKEN,
} from './api-test-helpers';

const store = vi.hoisted(() => ({
    app: {} as AppData,
    session: {} as Record<string, unknown>,
    local: {} as Record<string, unknown>,
}));
vi.mock('webextension-polyfill', () => {
    const area = (key: 'session' | 'local') => ({
        get: vi.fn(async () => store[key]),
        set: vi.fn(async (values) => {
            Object.assign(store[key], structuredClone(values));
        }),
        remove: vi.fn(async (name) => {
            delete store[key][name];
        }),
    });
    return {
        default: {
            alarms: {
                onAlarm: { addListener: vi.fn() },
                create: vi.fn(),
                clear: vi.fn(),
            },
            storage: { local: area('local'), session: area('session') },
            runtime: { sendMessage: vi.fn(async () => undefined) },
        },
    };
});
vi.mock('../../src/services/secureStorage', () => ({
    decryptToken: async () => TOKEN,
    decryptAppData: vi.fn(async () => structuredClone(store.app)),
    decryptHiddenPrIds: async () => [],
    encryptAppData: vi.fn(async (value, _password, guard) => {
        guard();
        store.app = structuredClone(value);
    }),
    createDetailCacheCipher: async () => ({
        load: async () => null,
        save: async () => 1,
    }),
}));
vi.mock('../../src/background/notifications', () => ({
    setBadgeText: vi.fn(),
    createNotification: vi.fn(async () => 'displayed'),
}));

const origin = Date.parse('2030-06-01T00:00:00Z');
const at = (minutes: number) => origin + minutes * 60_000;
const clock = (minutes: number) => vi.setSystemTime(at(minutes));
let alarm: Parameters<typeof browser.alarms.onAlarm.addListener>[0];
const tick = async (minutes: number) => {
    clock(minutes);
    await alarm({
        name: constants.ALARM_NAME,
        scheduledTime: Date.now(),
        periodInMinutes: 5,
    });
};
let ids: number[];
let intercept: (url: string) => Response | Promise<Response> | undefined;
let gets: ReturnType<typeof installFetch>;
const complete = { id: 1, status: 'completed', conclusion: 'success' };
const running = { id: 2, status: 'in_progress', conclusion: null };
const checks = (...runs: (typeof complete | typeof running)[]) =>
    jsonResponse({ total_count: runs.length, check_runs: runs });

beforeEach(async () => {
    vi.useFakeTimers();
    clock(0);
    for (const level of ['debug', 'log', 'error'] as const)
        vi.spyOn(console, level).mockImplementation(() => undefined);
    activatePullRequestSession();
    state.rememberPassword = true;
    state.sessionPassword = 'fixture';
    state.lastNewPRNotificationTime = 0;
    store.local = {};
    store.session = {};
    store.app = {
        pullRequests: [],
        lastUpdated: new Date().toISOString(),
        preferences: { customQuery: 'is:pr A' },
    };
    ids = [1];
    intercept = () => undefined;
    vi.clearAllMocks();
    setupAlarms();
    alarm = vi.mocked(browser.alarms.onAlarm.addListener).mock.calls[0]![0];
    gets = installFetch((url) => {
        const override = intercept(url);
        if (override) return override;
        if (url.endsWith('/user')) return jsonResponse(USER);
        if (url.includes('/search/issues')) {
            const page = Number(new URL(url).searchParams.get('page'));
            const start = (page - 1) * 100;
            return searchResponse(
                ids.slice(start, start + 100).map(searchItem),
                {
                    total_count: ids.length,
                }
            );
        }
        if (url.includes('/reviews')) return jsonResponse([]);
        if (url.includes('/check-runs')) return checks(complete);
        return jsonResponse(prDetail(Number(url.split('/').at(-1))));
    });
});

afterEach(() => {
    state.rememberPassword = false;
    invalidatePullRequestSession();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it('rejects invalid selections without touching a quiet schedule, snapshot or pending alerts', async () => {
    await quietUntil();
    store.app.pendingNotificationPullRequestIds = [1];
    const before = structuredClone(store);
    vi.clearAllMocks();
    expect(await checkPullRequests(true, 'abcd')).toMatchObject({
        status: 'invalid-query',
    });
    expect(gets).not.toHaveBeenCalled();
    expect(store).toEqual(before);
    expect(state.polling?.quiet).toBe(3);
});

it('skips legacy issue searches across scheduled, popup and manual checks until corrected', async () => {
    store.app.preferences!.customQuery = 'abcd';
    const before = structuredClone(store);
    expect(await checkPullRequests()).toMatchObject({
        status: 'invalid-query',
    });
    await tick(5);
    state.sessionPassword = null;
    store.session.sessionPassword = 'fixture';
    restorePolling(store.session[POLLING_KEY]);
    await tick(10);
    expect(state.sessionPassword).toBe('fixture');
    delete store.session.sessionPassword;
    expect(await checkPullRequests(true)).toMatchObject({
        status: 'invalid-query',
    });
    expect(createNotification).not.toHaveBeenCalled();
    expect(setBadgeText).not.toHaveBeenCalled();
    expect(encryptAppData).not.toHaveBeenCalled();
    expect(gets).not.toHaveBeenCalled();
    expect(store).toEqual(before);
    await checkPullRequests(true, 'is:pr abcd');
    expect(gets).toHaveBeenCalledTimes(5);
    expect(store.app.oldPullRequests?.map((pr) => pr.id)).toEqual([1]);
    expect(createNotification).not.toHaveBeenCalled();
});

async function quietUntil(minutes = 45) {
    await checkPullRequests();
    for (let t = 5; t <= minutes; t += 5) await tick(t);
}

it.each([
    [0, 2],
    [1, 5],
    [5, 17],
    [10, 32],
    [20, 62],
    [40, 122],
    [100, 302],
    [250, 754],
    [500, 1506],
    [1000, 3011],
])(
    'retains the %i-PR request budget of %i across a quiet hour',
    async (count, budget) => {
        if (count > 100) store.app.preferences!.largeSearchAccepted = true;
        ids = Array.from({ length: count }, (_, i) => i + 1);
        await tick(0);
        expect(gets).toHaveBeenCalledTimes(budget);
        expect(store.app.pullRequests).toHaveLength(count);
        expect(state.polling?.quiet).toBe(0);
        vi.clearAllMocks();
        for (let t = 5; t <= 60; t += 5) await tick(t);
        const checks = count === 0 ? 12 : 7;
        expect(state.polling).toMatchObject({
            checkedAt: at(count === 0 ? 60 : 55),
            quiet: count === 0 ? 0 : 3,
        });
        expect(gets).toHaveBeenCalledTimes(checks * budget);
        expect(encryptAppData).toHaveBeenCalledTimes(checks);
        expect(browser.storage.session.set).toHaveBeenCalledTimes(checks);
        expect(createNotification).not.toHaveBeenCalled();
        expect(store.app.pullRequests).toHaveLength(count);
    }
);

it('maintains ten-minute checks across eight hours of worker restarts with no skip side effects', async () => {
    await checkPullRequests();
    const active: number[] = [];
    const operations = [
        gets,
        decryptAppData,
        encryptAppData,
        createNotification,
        setBadgeText,
        browser.runtime.sendMessage,
        browser.storage.local.get,
        browser.storage.session.set,
        browser.storage.session.remove,
    ];
    const counts = () =>
        operations.map((mock) => vi.mocked(mock).mock.calls.length);
    for (let t = 5; t <= 8 * 60; t += 5) {
        clock(t);
        state.polling = undefined;
        state.lastRefreshTime = 0;
        restorePolling(store.session[POLLING_KEY]);
        const before = counts();
        const snapshot = store.app;
        await tick(t);
        if (snapshot === store.app) expect(counts()).toEqual(before);
        else active.push(t);
    }
    expect(active).toEqual([
        5,
        10,
        ...Array.from({ length: 47 }, (_, index) => 15 + index * 10),
    ]);
    // Include the initial baseline before the 49 scheduled checks.
    expect(gets).toHaveBeenCalledTimes(50 * 5);
    expect(encryptAppData).toHaveBeenCalledTimes(50);
    expect(browser.storage.session.set).toHaveBeenCalledTimes(50);
    expect(browser.storage.session.get).not.toHaveBeenCalled();
    expect(browser.alarms.create).not.toHaveBeenCalled();
    expect(store.session).toEqual({
        [POLLING_KEY]: {
            anchor: at(475),
            checkedAt: at(475),
            quiet: 3,
            retryDelivery: false,
        },
    });
});

it('keeps the empty search at five minutes and notifies once when the first PR appears', async () => {
    ids = [];
    await quietUntil();
    expect(gets).toHaveBeenCalledTimes(20);
    expect(state.polling?.quiet).toBe(0);
    ids = [42];
    await tick(50);
    await tick(55);
    expect(createNotification).toHaveBeenCalledOnce();
    expect(store.app.oldPullRequests?.map(({ id }) => id)).toEqual(ids);
    expect(store.app.pendingNotificationPullRequestIds).toEqual([]);
    expect(state.polling?.quiet).toBe(1);
});

it('restores five-minute popup freshness separately from ten-minute background checks', async () => {
    await quietUntil();
    gets.mockClear();
    clock(47);
    restorePolling(store.session[POLLING_KEY]);
    await checkPullRequests();
    expect(gets).not.toHaveBeenCalled();
    await tick(50);
    clock(52);
    await checkPullRequests();
    await checkPullRequests();
    expect(gets).toHaveBeenCalledTimes(5);
    expect(state.polling?.quiet).toBe(3);
    await tick(55);
    await tick(60);
    expect(gets).toHaveBeenCalledTimes(5);
    expect(browser.alarms.create).toHaveBeenCalledExactlyOnceWith(
        constants.ALARM_NAME,
        { when: at(62), periodInMinutes: 5 }
    );
    ids.push(2);
    await tick(62);
    expect(state.polling?.quiet).toBe(0);
    expect(createNotification).toHaveBeenCalledOnce();
    await tick(67);
    expect(state.polling?.quiet).toBe(1);
});

it('lets a manual refresh through during a skip, applies its own throttle and realigns the next alarm', async () => {
    await quietUntil();
    gets.mockClear();
    await Promise.all([tick(50), checkPullRequests(true)]);
    expect(state.polling?.quiet).toBe(0);
    await checkPullRequests(true, ' is:pr A ');
    expect(gets).toHaveBeenCalledTimes(5);
    expect(store.app.preferences?.customQuery).toBe(' is:pr A ');
    expect(store.app.snapshotQuery).toBeUndefined();
    clock(54);
    await checkPullRequests(true);
    await tick(55);
    expect(browser.alarms.create).toHaveBeenCalledWith(constants.ALARM_NAME, {
        when: at(59),
        periodInMinutes: 5,
    });
    await tick(59);
    expect(gets).toHaveBeenCalledTimes(15);
});

it.each(['alarm', 'manual'] as const)(
    'shares the %s request with manual, popup and alarm callers, giving manual reset priority',
    async (first) => {
        await quietUntil();
        const gate = Promise.withResolvers<Response>();
        const ready = Promise.withResolvers<void>();
        intercept = (url) => {
            if (url.endsWith('/user')) {
                ready.resolve();
                return gate.promise;
            }
        };
        gets.mockClear();
        clock(60);
        const work = first === 'alarm' ? tick(60) : checkPullRequests(true);
        await ready.promise;
        const joined = [
            work,
            checkPullRequests(),
            checkPullRequests(true),
            tick(60),
        ];
        gate.resolve(jsonResponse(USER));
        await Promise.all(joined);
        await checkPullRequests(true);
        expect(gets).toHaveBeenCalledTimes(5);
        expect(state.polling?.quiet).toBe(0);
    }
);

it('never credits the displaced search and establishes a silent replacement baseline', async () => {
    await quietUntil();
    const ready = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<Response>();
    intercept = (url) => {
        if (url.endsWith('/user')) {
            ready.resolve();
            return gate.promise;
        }
    };
    const old = tick(60);
    await ready.promise;
    ids = [2];
    intercept = () => undefined;
    const replacement = checkPullRequests(true, 'is:pr B');
    gate.resolve(jsonResponse(USER));
    await Promise.all([old, replacement]);
    expect(state.polling?.quiet).toBe(0);
    expect(store.app.preferences?.customQuery).toBe('is:pr B');
    expect(store.app.pullRequests.map((item) => item.id)).toEqual([2]);
    expect(createNotification).not.toHaveBeenCalled();
    await checkPullRequests(true, null);
    expect(store.app.preferences?.customQuery).toBeUndefined();
    expect(state.polling?.quiet).toBe(0);
    expect(createNotification).not.toHaveBeenCalled();
});

it('resets after a failed selection and does not promote the old query on retry', async () => {
    await quietUntil();
    intercept = (url) =>
        url.includes('/search/issues') ? jsonResponse({}, 503) : undefined;
    clock(47);
    await checkPullRequests(true, 'is:pr B');
    expect(store.app.snapshotQuery).toBe('is:pr A');
    expect(store.session[POLLING_KEY]).toBeUndefined();
    expect(state.polling).toBeUndefined();
    intercept = () => undefined;
    await tick(50);
    expect(browser.alarms.create).toHaveBeenCalledWith(constants.ALARM_NAME, {
        when: at(52),
        periodInMinutes: 5,
    });
    expect(store.app.snapshotQuery).toBe('is:pr A');
    await tick(52);
    expect(store.app.snapshotQuery).toBeUndefined();
    expect(state.polling?.quiet).toBe(0);
    expect(store.app.pendingNotificationPullRequestIds).toEqual([]);
});

it('separates deferred notification delivery from discovery during a quiet interval', async () => {
    await quietUntil(10);
    store.app.pendingNotificationPullRequestIds = [1];
    vi.mocked(createNotification).mockResolvedValueOnce('throttled');
    await tick(15);
    expect(state.polling?.retryDelivery).toBe(true);
    const before = structuredClone(store.app);
    gets.mockClear();
    await tick(20);
    expect(gets).not.toHaveBeenCalled();
    expect(createNotification).toHaveBeenCalledTimes(2);
    expect(store.app).toEqual({
        ...before,
        pendingNotificationPullRequestIds: [],
    });
    expect(state.polling).toMatchObject({
        quiet: 3,
        checkedAt: at(15),
        retryDelivery: false,
    });
    await tick(25);
    expect(createNotification).toHaveBeenCalledTimes(2);
});

it.each([
    ['failed reviews', '/reviews', () => jsonResponse({}, 503)],
    ['malformed reviews', '/reviews', () => jsonResponse({})],
    ['missing CI', '/check-runs', () => jsonResponse({}, 503)],
    ['active CI', '/check-runs', () => checks(running)],
    [
        'failing with another check active',
        '/check-runs',
        () => checks({ ...complete, conclusion: 'failure' }, running),
    ],
] as const)(
    'does not count %s as quiet even with an unchanged display fallback',
    async (_label, endpoint, response) => {
        intercept = (url) => (url.includes(endpoint) ? response() : undefined);
        await quietUntil(25);
        expect(gets).toHaveBeenCalledTimes(30);
        expect(state.polling?.quiet).toBeNull();
        expect(store.app.lastSuccessfulRefreshAt).toBe(
            new Date(at(25)).toISOString()
        );
        intercept = () => undefined;
        await tick(30);
        expect(state.polling?.quiet).toBe(0);
    }
);

it.each(['no-ci', 'failing'])(
    'allows stable %s and pending human review to back off',
    async (status) => {
        intercept = (url) => {
            if (url.includes('/check-runs'))
                return status === 'no-ci'
                    ? checks()
                    : checks({ ...complete, conclusion: 'failure' });
            if (url.endsWith('/status'))
                return jsonResponse({
                    state: 'pending',
                    statuses: [],
                    total_count: 0,
                });
        };
        await quietUntil();
        expect(store.app.pullRequests[0]).toMatchObject({
            ci_status: status,
            review_status: 'pending',
        });
        expect(state.polling?.quiet).toBe(3);
    }
);

it.each(['/user', '/reviews'])(
    'honours a %s cooldown on every trigger and resumes on the first eligible tick',
    async (endpoint) => {
        await quietUntil();
        intercept = (url) =>
            url.includes(endpoint)
                ? jsonResponse({}, 429, { 'retry-after': '600' })
                : undefined;
        await tick(55);
        expect(state.polling).toBeUndefined();
        const deadline = store.local[GITHUB_RATE_LIMIT_COOLDOWN_KEY];
        expect(deadline).toMatchObject({ nextAllowedAt: at(65) });
        expect(store.app.lastSuccessfulRefreshAt).toBe(
            new Date(at(endpoint === '/user' ? 45 : 55)).toISOString()
        );
        gets.mockClear();
        await tick(60);
        await checkPullRequests();
        await checkPullRequests(true);
        await checkPullRequests(true, 'is:pr B');
        expect(gets).not.toHaveBeenCalled();
        expect(store.local[GITHUB_RATE_LIMIT_COOLDOWN_KEY]).toEqual(deadline);
        intercept = () => undefined;
        await tick(65);
        expect(gets).toHaveBeenCalledTimes(5);
        expect(state.polling?.quiet).toBe(0);
        expect(store.local[GITHUB_RATE_LIMIT_COOLDOWN_KEY]).toBeUndefined();
    }
);

it('preserves the last good encrypted snapshot on failure and retries at the next tick', async () => {
    await quietUntil();
    const good = structuredClone(store.app);
    vi.mocked(encryptAppData).mockRejectedValueOnce(new Error('quota'));
    await tick(60);
    expect(store.app).toEqual(good);
    expect(state.polling).toBeUndefined();
    await tick(65);
    expect(state.polling).toMatchObject({ quiet: 0, checkedAt: at(65) });
});

it('falls back to five minutes if the optional scheduling write fails after a valid commit', async () => {
    await quietUntil();
    vi.mocked(browser.storage.session.set).mockRejectedValueOnce(
        new Error('quota')
    );
    await tick(60);
    expect(store.app.lastSuccessfulRefreshAt).toBe(
        new Date(at(60)).toISOString()
    );
    expect(state.polling).toBeUndefined();
    expect(store.session[POLLING_KEY]).toBeUndefined();
    await tick(65);
    expect(store.session[POLLING_KEY]).toMatchObject({
        quiet: 0,
        checkedAt: at(65),
    });
});

it('expires safely while the scheduling write is pending, then refreshes a new account immediately', async () => {
    await quietUntil();
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    vi.mocked(browser.storage.session.set).mockImplementationOnce(
        async (values) => {
            started.resolve();
            await gate.promise;
            Object.assign(store.session, values);
        }
    );
    const pending = tick(60);
    await started.promise;
    const expiry = alarm({
        name: constants.PASSWORD_EXPIRY_ALARM,
        scheduledTime: at(60),
    });
    gate.resolve();
    await Promise.all([pending, expiry]);
    expect(state.sessionLocked).toBe(true);
    expect(store.session[POLLING_KEY]).toBeUndefined();
    await tick(65);
    expect(state.polling).toBeUndefined();
    activatePullRequestSession();
    state.sessionPassword = 'different';
    await checkPullRequests();
    expect(state.polling).toMatchObject({ quiet: 0, checkedAt: at(65) });
    expect(store.session[POLLING_KEY]).toBeUndefined();
});

it('does not let a waking alarm block the popup or satisfy a refresh for another session', async () => {
    await quietUntil();
    const ready = Promise.withResolvers<void>();
    setupAlarms(ready.promise);
    alarm = vi.mocked(browser.alarms.onAlarm.addListener).mock.calls[1]![0];
    gets.mockClear();
    const blocked = tick(50);
    clock(52);
    await checkPullRequests();
    expect(gets).toHaveBeenCalledTimes(5);
    expect(state.polling?.quiet).toBe(3);
    invalidatePullRequestSession();
    activatePullRequestSession();
    state.sessionPassword = 'another account';
    ready.resolve();
    await blocked;
    expect(gets).toHaveBeenCalledTimes(5);
    expect(state.polling).toBeUndefined();
    await checkPullRequests();
    expect(gets).toHaveBeenCalledTimes(10);
    expect(state.polling?.quiet).toBe(0);
});

it('does one check on wake with no burst of catch-up work after a long sleep', async () => {
    await quietUntil();
    gets.mockClear();
    clock(180);
    for (const t of [50, 55, 60]) {
        await alarm({
            name: constants.ALARM_NAME,
            scheduledTime: at(t),
            periodInMinutes: 5,
        });
    }
    expect(gets).toHaveBeenCalledTimes(5);
    expect(state.polling).toMatchObject({ anchor: at(180), quiet: 0 });
    await tick(185);
    expect(gets).toHaveBeenCalledTimes(10);
});

it('a fresh popup does not swallow the due alarm after a slow scheduled response', async () => {
    await quietUntil(0);
    intercept = (url) => {
        if (url.endsWith('/user')) vi.advanceTimersByTime(45_000);
    };
    await tick(5);
    clock(10);
    await Promise.all([checkPullRequests(), tick(10)]);
    expect(state.polling).toMatchObject({
        anchor: at(10),
        checkedAt: at(10) + 45_000,
        quiet: 2,
    });
});

it('counts a manual caller joining even during the final scheduling write', async () => {
    await quietUntil();
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    vi.mocked(browser.storage.session.set).mockImplementationOnce(
        async (values) => {
            started.resolve();
            await gate.promise;
            Object.assign(store.session, values);
        }
    );
    gets.mockClear();
    const pending = tick(60);
    await started.promise;
    const joined = checkPullRequests(true);
    gate.resolve();
    await Promise.all([pending, joined]);
    expect(gets).toHaveBeenCalledTimes(5);
    expect(store.session[POLLING_KEY]).toMatchObject({
        quiet: 0,
        checkedAt: at(60),
    });
});

it('retires a stale delivery hint before a worker could stop after a new encrypted publication', async () => {
    await quietUntil();
    ids.push(2);
    const delivery = Promise.withResolvers<'displayed'>();
    const started = Promise.withResolvers<void>();
    vi.mocked(createNotification).mockImplementationOnce(async () => {
        started.resolve();
        return delivery.promise;
    });
    const pending = tick(60);
    await started.promise;
    expect(store.app.pendingNotificationPullRequestIds).toEqual([2]);
    expect(store.session[POLLING_KEY]).toBeUndefined();
    delivery.resolve('displayed');
    await pending;
    expect(store.session[POLLING_KEY]).toMatchObject({
        quiet: 0,
        retryDelivery: false,
    });
    expect(store.app.pendingNotificationPullRequestIds).toEqual([]);
});

it('shares a running manual check with a whitespace-only save inside the throttle', async () => {
    await quietUntil();
    const gate = Promise.withResolvers<Response>();
    const ready = Promise.withResolvers<void>();
    gets.mockClear();
    ids.push(2);
    intercept = (url) => {
        if (url.endsWith('/user')) {
            ready.resolve();
            return gate.promise;
        }
    };
    clock(47);
    const first = checkPullRequests(true);
    await ready.promise;
    const second = checkPullRequests(true, ' is:pr A ');
    gate.resolve(jsonResponse(USER));
    await Promise.all([first, second]);
    expect(second).toBe(first);
    expect(gets).toHaveBeenCalledTimes(8);
    expect(store.app.pullRequests.map(({ id }) => id)).toEqual([1, 2]);
    expect(createNotification).toHaveBeenCalledOnce();
    expect(state.polling?.quiet).toBe(0);
});

it('does not burst on repeated wake events when the first attempt fails', async () => {
    await quietUntil();
    gets.mockClear();
    intercept = (url) =>
        url.endsWith('/user') ? jsonResponse({}, 503) : undefined;
    clock(180);
    for (const t of [50, 55, 60])
        await alarm({ name: constants.ALARM_NAME, scheduledTime: at(t) });
    expect(gets).toHaveBeenCalledOnce();
    expect(state.polling).toBeUndefined();
    intercept = () => undefined;
    await tick(185);
    expect(state.polling).toMatchObject({ checkedAt: at(185), quiet: 0 });
});

it('keeps five minutes when a combined failing status includes a pending context', async () => {
    intercept = (url) => {
        if (url.includes('/check-runs')) return checks();
        if (url.endsWith('/status'))
            return jsonResponse({
                state: 'failure',
                total_count: 2,
                statuses: [{ state: 'failure' }, { state: 'pending' }],
            });
    };
    await quietUntil(25);
    expect(gets).toHaveBeenCalledTimes(36);
    expect(store.app.pullRequests[0]?.ci_status).toBe('failing');
    expect(state.polling?.quiet).toBeNull();
});

it('protects a growing search on a due alarm and preserves the quiet count and pending alerts while paused', async () => {
    await quietUntil();
    const baseline = structuredClone(store.app.pullRequests);
    store.app.pendingNotificationPullRequestIds = [1];
    ids = Array.from({ length: 101 }, (_, i) => i + 1);
    const schedule = structuredClone(state.polling);
    vi.clearAllMocks();
    await tick(55);
    expect(store.app.preferences?.searchHold?.matches).toBe(101);
    await tick(60);
    await resolveSearchHold(
        previewPortName(),
        store.app.preferences!.searchHold!.id,
        'pause'
    );
    restorePolling(store.session[POLLING_KEY]);
    await tick(65);
    await tick(70);
    expect(gets).toHaveBeenCalledTimes(2);
    expect(state.polling).toEqual(schedule);
    expect(store.app.pullRequests).toEqual(baseline);
    expect(store.app.oldPullRequests).toEqual(baseline);
    expect(store.app.pendingNotificationPullRequestIds).toEqual([1]);
    expect(encryptAppData).toHaveBeenCalledTimes(2);
    expect(browser.storage.session.set).not.toHaveBeenCalled();
    expect(setBadgeText).not.toHaveBeenCalled();
    expect(createNotification).not.toHaveBeenCalled();
});
