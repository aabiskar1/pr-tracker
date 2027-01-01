import browser from 'webextension-polyfill';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    activatePullRequestSession,
    checkPullRequests,
    invalidatePullRequestSession,
    resetPullRequestManagerStateForTests,
} from '../../src/background/prManager';
import { applyAppDataMutation } from '../../src/background/appDataStore';
import { replayPendingPullRequestNotificationsForActiveSession } from '../../src/background/notificationReplay';
import { constants, state } from '../../src/background/state';
import { fetchPullRequests, handleApiError } from '../../src/background/api';
import {
    clearGitHubRateLimitCooldown,
    formatGitHubCooldownTime,
    getActiveGitHubRateLimitCooldown,
    persistGitHubRateLimitCooldown,
    type GitHubRateLimitCooldown,
} from '../../src/background/githubRateLimit';
import {
    createNotification,
    setBadgeText,
} from '../../src/background/notifications';
import {
    decryptAppData,
    decryptHiddenPrIds,
    decryptToken,
    encryptAppData,
    createDetailCacheCipher,
} from '../../src/services/secureStorage';
import type { AppData, PullRequest } from '../../src/types';

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {
            sendMessage: vi.fn(async () => undefined),
        },
        storage: {
            session: {
                get: vi.fn(async () => ({})),
            },
            local: {
                get: vi.fn(async () => ({})),
            },
        },
    },
}));

vi.mock('../../src/services/secureStorage', () => ({
    decryptToken: vi.fn(),
    decryptAppData: vi.fn(),
    encryptAppData: vi.fn(),
    decryptHiddenPrIds: vi.fn(),
    createDetailCacheCipher: vi.fn(),
}));

vi.mock('../../src/background/api', () => ({
    fetchPullRequests: vi.fn(),
    handleApiError: vi.fn(async () => ({
        message: 'Request failed',
        isRateLimit: false,
        isAuth: false,
    })),
}));

vi.mock('../../src/background/githubRateLimit', () => ({
    clearGitHubRateLimitCooldown: vi.fn(async () => undefined),
    formatGitHubCooldownTime: vi.fn(() => '09:10'),
    getActiveGitHubRateLimitCooldown: vi.fn(async () => null),
    persistGitHubRateLimitCooldown: vi.fn(async () => undefined),
}));

vi.mock('../../src/background/notifications', () => ({
    createNotification: vi.fn(async () => 'displayed'),
    setBadgeText: vi.fn(async () => undefined),
}));

const PASSWORD = 'active-password';
const TOKEN = 'sanitized-token';
const FIXED_TIME = new Date('2030-06-07T08:09:10.000Z');
const COOLDOWN: GitHubRateLimitCooldown = {
    classification: 'primary',
    nextAllowedAt: FIXED_TIME.getTime() + 60_000,
    deadlineSource: 'reset',
    resource: 'core',
};

const pullRequest = (id: number): PullRequest => ({
    id,
    title: `PR ${id}`,
    html_url: `https://github.com/acme/repo/pull/${id}`,
    repository: { name: 'repo' },
    state: 'open',
    draft: false,
    created_at: '2030-06-01T00:00:00.000Z',
    requested_reviewers: [],
});

const appData = (overrides: Partial<AppData> = {}): AppData => ({
    pullRequests: [],
    oldPullRequests: [],
    lastUpdated: '2030-06-01T00:00:00.000Z',
    preferences: { notificationsEnabled: true },
    pendingNotificationPullRequestIds: [],
    ...overrides,
});

const clone = <T>(value: T): T => structuredClone(value);
const successfulFetch = (
    pullRequests: PullRequest[],
    rateLimit?: GitHubRateLimitCooldown
) => ({
    status: 'success' as const,
    pullRequests,
    ...(rateLimit ? { rateLimit } : {}),
});
const deferred = <T>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
};
const refreshSessionMatcher = () =>
    expect.objectContaining({
        signal: expect.any(AbortSignal),
        isValid: expect.any(Function),
    });

describe('background PR polling and notification decisions', () => {
    let storedData: AppData;

    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        vi.setSystemTime(FIXED_TIME);
        delete (globalThis as { _prTrackerLastManual?: number })
            ._prTrackerLastManual;
        state.sessionPassword = PASSWORD;
        state.rememberPassword = false;
        state.sessionGeneration = 0;
        state.sessionLocked = false;
        state.lastRefreshTime = 0;
        state.isCheckingPRs = false;
        state.lastNewPRNotificationTime = 0;
        storedData = appData();
        vi.mocked(decryptToken).mockResolvedValue(TOKEN);
        vi.mocked(decryptAppData).mockImplementation(async () =>
            clone(storedData)
        );
        vi.mocked(encryptAppData).mockImplementation(async (data) => {
            storedData = clone(data as AppData);
        });
        vi.mocked(decryptHiddenPrIds).mockResolvedValue([]);
        vi.mocked(fetchPullRequests)
            .mockReset()
            .mockResolvedValue(successfulFetch([]));
        vi.mocked(createNotification)
            .mockReset()
            .mockResolvedValue('displayed');
        vi.mocked(getActiveGitHubRateLimitCooldown).mockResolvedValue(null);
        vi.mocked(browser.storage.session.get).mockResolvedValue({});
        vi.mocked(browser.storage.local.get).mockResolvedValue({});
        vi.mocked(browser.runtime.sendMessage).mockResolvedValue(undefined);
        vi.stubGlobal(
            'fetch',
            vi.fn(
                async () =>
                    new Response(JSON.stringify({ login: 'octo-user' }), {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' },
                    })
            )
        );
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it.each([true, false])(
        'records successful refresh only at snapshot commit (manual=%s)',
        async (manual) => {
            const pending = deferred<ReturnType<typeof successfulFetch>>();
            storedData.lastSuccessfulRefreshAt = '2030-06-01T00:00:00.000Z';
            vi.mocked(fetchPullRequests).mockReturnValueOnce(pending.promise);
            const refresh = checkPullRequests(manual);
            await vi.waitFor(() =>
                expect(fetchPullRequests).toHaveBeenCalledOnce()
            );
            expect(storedData.lastSuccessfulRefreshAt).toBe(
                '2030-06-01T00:00:00.000Z'
            );
            vi.setSystemTime(new Date(FIXED_TIME.getTime() + 1000));
            pending.resolve(successfulFetch([pullRequest(1)]));
            await refresh;
            expect(storedData.lastSuccessfulRefreshAt).toBe(
                new Date(FIXED_TIME.getTime() + 1000).toISOString()
            );
            expect(storedData.pullRequests).toEqual([pullRequest(1)]);
        }
    );

    it('publishes the complete snapshot when optional cache storage exceeds quota', async () => {
        const save = vi.fn(async () => {
            throw new Error('quota');
        });
        vi.mocked(createDetailCacheCipher).mockResolvedValueOnce({
            load: async () => null,
            save,
        });
        vi.mocked(fetchPullRequests).mockImplementationOnce(
            async (_token, _user, _query, _notify, _session, cache) => {
                cache!.record(
                    'https://api.github.com/repos/acme/repo/pulls/1',
                    new Response(null, { headers: { etag: '"v1"' } }),
                    { id: 1, html_url: 'https://github.com/acme/repo/pull/1' }
                );
                return successfulFetch([pullRequest(1)]);
            }
        );
        await checkPullRequests(true);
        expect(save).toHaveBeenCalledOnce();
        expect(storedData.pullRequests).toEqual([pullRequest(1)]);
        expect(storedData.oldPullRequests).toEqual([pullRequest(1)]);
        expect(storedData.lastSuccessfulRefreshAt).toBe(
            FIXED_TIME.toISOString()
        );
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'DATA_UPDATED' })
        );
        expect(setBadgeText).toHaveBeenCalledWith('1');
    });

    it.each(['request', 'required-detail', 'persistence', 'invalidation'])(
        'preserves the successful timestamp after %s failure',
        async (failure) => {
            storedData.lastSuccessfulRefreshAt = '2030-06-01T00:00:00.000Z';
            const original = clone(storedData);
            if (failure === 'request') {
                vi.mocked(fetchPullRequests).mockRejectedValueOnce(
                    new Error('GitHub unavailable')
                );
            } else if (failure === 'required-detail') {
                vi.mocked(fetchPullRequests).mockResolvedValueOnce({
                    status: 'failure',
                });
            } else if (failure === 'persistence') {
                vi.mocked(encryptAppData).mockRejectedValueOnce(
                    new Error('Storage failed')
                );
            } else {
                vi.mocked(fetchPullRequests).mockImplementationOnce(
                    async () => {
                        invalidatePullRequestSession();
                        return successfulFetch([pullRequest(1)]);
                    }
                );
            }
            await checkPullRequests(true);
            expect(storedData).toEqual(original);
            expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
                expect.objectContaining({ type: 'DATA_UPDATED' })
            );
        }
    );

    it('does not record success when reset invalidates the session during encryption', async () => {
        storedData.lastSuccessfulRefreshAt = '2030-06-01T00:00:00.000Z';
        const original = clone(storedData);
        vi.mocked(encryptAppData).mockImplementationOnce(
            async (_data, _password, beforeStore) => {
                invalidatePullRequestSession();
                beforeStore?.();
                throw new Error('Invalidated write should not reach storage');
            }
        );
        await checkPullRequests(true);
        expect(storedData).toEqual(original);
    });

    it('fetches, badges, persists, publishes an update, and advances the comparison snapshot', async () => {
        const prs = [pullRequest(1), pullRequest(2)];
        storedData = appData({
            oldPullRequests: [pullRequest(1)],
            preferences: {
                notificationsEnabled: true,
                customQuery: 'is:pr org:acme',
            },
            pendingNotificationPullRequestIds: [],
        });
        vi.mocked(fetchPullRequests).mockResolvedValue(successfulFetch(prs));

        await checkPullRequests(true);

        expect(fetch).toHaveBeenCalledWith(
            'https://api.github.com/user',
            expect.objectContaining({
                signal: expect.any(AbortSignal),
                headers: {
                    Authorization: `token ${TOKEN}`,
                    Accept: 'application/vnd.github.v3+json',
                },
            })
        );
        expect(fetchPullRequests).toHaveBeenCalledWith(
            TOKEN,
            { login: 'octo-user' },
            'is:pr org:acme',
            expect.any(Function),
            refreshSessionMatcher(),
            expect.objectContaining({ lookup: expect.any(Function) })
        );
        expect(setBadgeText).toHaveBeenCalledWith('2');
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
            type: 'DATA_UPDATED',
            timestamp: FIXED_TIME.getTime(),
        });
        expect(storedData).toEqual({
            pullRequests: prs,
            oldPullRequests: prs,
            lastUpdated: FIXED_TIME.toISOString(),
            lastSuccessfulRefreshAt: FIXED_TIME.toISOString(),
            preferences: {
                notificationsEnabled: true,
                customQuery: 'is:pr org:acme',
            },
            pendingNotificationPullRequestIds: [],
        });
        // The complete snapshot and pending IDs commit together, before delivery.
        expect(encryptAppData).toHaveBeenCalledTimes(2);
        expect(vi.mocked(encryptAppData).mock.calls[0][0]).toEqual({
            ...storedData,
            pendingNotificationPullRequestIds: [2],
        });
        expect(clearGitHubRateLimitCooldown).toHaveBeenCalledOnce();
        expect(state.isCheckingPRs).toBe(false);
    });

    it('silently suppresses an automatic refresh during an active cooldown', async () => {
        storedData.pendingNotificationPullRequestIds = [7];
        const originalData = clone(storedData);
        vi.mocked(getActiveGitHubRateLimitCooldown).mockResolvedValue(COOLDOWN);

        await checkPullRequests(false);

        expect(fetch).not.toHaveBeenCalled();
        expect(fetchPullRequests).not.toHaveBeenCalled();
        expect(setBadgeText).not.toHaveBeenCalled();
        expect(encryptAppData).not.toHaveBeenCalled();
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
        expect(createNotification).not.toHaveBeenCalled();
        expect(storedData).toEqual(originalData);
    });

    it('settles cleanly when invalidated during the cooldown lookup', async () => {
        const cooldownLookup = deferred<GitHubRateLimitCooldown | null>();
        vi.mocked(getActiveGitHubRateLimitCooldown).mockReturnValueOnce(
            cooldownLookup.promise
        );

        const refresh = checkPullRequests(false);
        await vi.waitFor(() =>
            expect(getActiveGitHubRateLimitCooldown).toHaveBeenCalledOnce()
        );
        invalidatePullRequestSession();
        state.sessionPassword = null;
        cooldownLookup.resolve(null);

        await expect(refresh).resolves.toBeUndefined();
        expect(fetch).not.toHaveBeenCalled();
        expect(createNotification).not.toHaveBeenCalled();
        expect(state.isCheckingPRs).toBe(false);
    });

    it('explains an active cooldown without making a manual refresh request', async () => {
        const originalData = clone(storedData);
        vi.mocked(getActiveGitHubRateLimitCooldown).mockResolvedValue(COOLDOWN);

        await checkPullRequests(true);

        expect(fetch).not.toHaveBeenCalled();
        expect(fetchPullRequests).not.toHaveBeenCalled();
        expect(setBadgeText).not.toHaveBeenCalled();
        expect(encryptAppData).not.toHaveBeenCalled();
        expect(browser.runtime.sendMessage).toHaveBeenCalledOnce();
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
            type: 'SHOW_ERROR',
            message:
                'GitHub rate limited until 09:10. Showing cached pull requests.',
        });
        expect(formatGitHubCooldownTime).toHaveBeenCalledWith(
            COOLDOWN.nextAllowedAt
        );
        expect(storedData).toEqual(originalData);
    });

    it('allows an expired cooldown to proceed and clears it after recovery', async () => {
        vi.mocked(getActiveGitHubRateLimitCooldown).mockResolvedValue(null);

        await checkPullRequests(true);

        expect(fetch).toHaveBeenCalledOnce();
        expect(fetchPullRequests).toHaveBeenCalledOnce();
        expect(clearGitHubRateLimitCooldown).toHaveBeenCalledOnce();
    });

    it('preserves cached success state when the top-level search fails', async () => {
        const cachedPrs = [pullRequest(1), pullRequest(2)];
        const previousPrs = [pullRequest(1)];
        storedData = appData({
            pullRequests: cachedPrs,
            oldPullRequests: previousPrs,
            pendingNotificationPullRequestIds: [2],
        });
        const originalData = clone(storedData);
        vi.mocked(fetchPullRequests).mockResolvedValue({ status: 'failure' });

        await checkPullRequests(true);

        expect(storedData).toEqual(originalData);
        expect(setBadgeText).not.toHaveBeenCalled();
        expect(encryptAppData).not.toHaveBeenCalled();
        expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: 'DATA_UPDATED' })
        );
        expect(createNotification).not.toHaveBeenCalled();
        expect(state.lastNewPRNotificationTime).toBe(0);
        expect(state.isCheckingPRs).toBe(false);
    });

    it('persists a new cooldown when a post-expiry search is rate limited', async () => {
        vi.mocked(fetchPullRequests).mockResolvedValue({
            status: 'failure',
            rateLimit: COOLDOWN,
        });

        await checkPullRequests(true);

        expect(persistGitHubRateLimitCooldown).toHaveBeenCalledWith(COOLDOWN);
        expect(clearGitHubRateLimitCooldown).not.toHaveBeenCalled();
        expect(setBadgeText).not.toHaveBeenCalled();
        expect(encryptAppData).not.toHaveBeenCalled();
    });

    it('persists an optional cooldown while completing the successful refresh', async () => {
        const prs = [pullRequest(1), pullRequest(2)];
        storedData = appData({ oldPullRequests: [pullRequest(1)] });
        vi.mocked(fetchPullRequests).mockResolvedValue(
            successfulFetch(prs, COOLDOWN)
        );

        await checkPullRequests(true);

        expect(persistGitHubRateLimitCooldown).toHaveBeenCalledWith(COOLDOWN);
        expect(clearGitHubRateLimitCooldown).not.toHaveBeenCalled();
        expect(setBadgeText).toHaveBeenCalledWith('2');
        expect(storedData.pullRequests).toEqual(prs);
        expect(storedData.oldPullRequests).toEqual(prs);
        expect(storedData.lastUpdated).toBe(FIXED_TIME.toISOString());
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
            type: 'DATA_UPDATED',
            timestamp: FIXED_TIME.getTime(),
        });
        expect(createNotification).toHaveBeenCalledWith(
            undefined,
            expect.objectContaining({
                title: 'New Pull Requests',
                message: 'You have 1 new pull request!',
            }),
            false,
            refreshSessionMatcher()
        );
    });

    it('suppresses the next refresh after a successful optional rate limit', async () => {
        vi.mocked(getActiveGitHubRateLimitCooldown)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(COOLDOWN);
        vi.mocked(fetchPullRequests).mockResolvedValue(
            successfulFetch([pullRequest(1)], COOLDOWN)
        );

        await checkPullRequests(true);
        await checkPullRequests(false);

        expect(fetch).toHaveBeenCalledOnce();
        expect(fetchPullRequests).toHaveBeenCalledOnce();
        expect(persistGitHubRateLimitCooldown).toHaveBeenCalledWith(COOLDOWN);
        expect(clearGitHubRateLimitCooldown).not.toHaveBeenCalled();
    });

    it('does not manufacture a cooldown for a non-rate-limit refresh failure', async () => {
        vi.mocked(fetchPullRequests).mockResolvedValue({ status: 'failure' });

        await checkPullRequests(true);

        expect(persistGitHubRateLimitCooldown).not.toHaveBeenCalled();
    });

    it('preserves cached and notification state when required PR details are incomplete', async () => {
        const cachedPrs = [pullRequest(1), pullRequest(2)];
        const previousPrs = [pullRequest(1)];
        storedData = appData({
            pullRequests: cachedPrs,
            oldPullRequests: previousPrs,
            pendingNotificationPullRequestIds: [2],
        });
        const originalData = clone(storedData);
        vi.mocked(fetchPullRequests).mockResolvedValue({ status: 'failure' });

        await checkPullRequests(true);

        expect(storedData).toEqual(originalData);
        expect(setBadgeText).not.toHaveBeenCalled();
        expect(encryptAppData).not.toHaveBeenCalled();
        expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: 'DATA_UPDATED' })
        );
        expect(state.lastNewPRNotificationTime).toBe(0);
    });

    it('recovers normally after an incomplete detail refresh', async () => {
        const cachedPrs = [pullRequest(1), pullRequest(2)];
        const recoveredPrs = [...cachedPrs, pullRequest(3)];
        storedData = appData({
            pullRequests: cachedPrs,
            oldPullRequests: cachedPrs,
        });
        vi.mocked(fetchPullRequests)
            .mockResolvedValueOnce({ status: 'failure' })
            .mockResolvedValueOnce(successfulFetch(recoveredPrs));

        await checkPullRequests(true);
        vi.advanceTimersByTime(4000);
        await checkPullRequests(true);

        expect(fetchPullRequests).toHaveBeenCalledTimes(2);
        expect(setBadgeText).toHaveBeenCalledOnce();
        expect(setBadgeText).toHaveBeenCalledWith('3');
        expect(storedData.pullRequests).toEqual(recoveredPrs);
        expect(storedData.oldPullRequests).toEqual(recoveredPrs);
        expect(createNotification).toHaveBeenCalledWith(
            undefined,
            expect.objectContaining({
                title: 'New Pull Requests',
                message: 'You have 1 new pull request!',
            }),
            false,
            refreshSessionMatcher()
        );
    });

    it('persists and publishes a successful empty search result', async () => {
        const cachedPrs = [pullRequest(1), pullRequest(2)];
        storedData = appData({
            pullRequests: cachedPrs,
            oldPullRequests: cachedPrs,
        });
        vi.mocked(fetchPullRequests).mockResolvedValue(successfulFetch([]));

        await checkPullRequests(true);

        expect(setBadgeText).toHaveBeenCalledWith('');
        expect(storedData.pullRequests).toEqual([]);
        expect(storedData.oldPullRequests).toEqual([]);
        expect(storedData.lastUpdated).toBe(FIXED_TIME.toISOString());
        expect(encryptAppData).toHaveBeenCalledOnce();
        expect(vi.mocked(encryptAppData).mock.calls[0][0]).toEqual(storedData);
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
            type: 'DATA_UPDATED',
            timestamp: FIXED_TIME.getTime(),
        });
        expect(state.isCheckingPRs).toBe(false);
    });

    it('keeps an empty legacy preference on the default dashboard', async () => {
        storedData = appData({ preferences: { customQuery: '' } });
        await checkPullRequests();
        expect(vi.mocked(fetchPullRequests).mock.calls[0]?.[2]).toBeUndefined();
        expect(storedData.lastSuccessfulRefreshAt).toBeDefined();
        expect(storedData.preferences?.customQuery).toBe('');
    });

    it('uses an explicit message query instead of the persisted custom query', async () => {
        storedData = appData({
            preferences: { customQuery: 'is:pr org:stored' },
        });

        await checkPullRequests(true, 'is:pr org:message');

        expect(fetchPullRequests).toHaveBeenCalledWith(
            TOKEN,
            { login: 'octo-user' },
            'is:pr org:message',
            expect.any(Function),
            refreshSessionMatcher(),
            expect.objectContaining({ lookup: expect.any(Function) })
        );
    });

    describe('notification baseline for the committed search', () => {
        const original = [pullRequest(1), pullRequest(2)];
        const replacement = [pullRequest(2), pullRequest(3)];

        beforeEach(() => {
            storedData = appData({
                pullRequests: original,
                oldPullRequests: original,
                preferences: {
                    customQuery: 'is:pr A',
                    notificationsEnabled: true,
                },
                pendingNotificationPullRequestIds: [1, 2],
                lastSuccessfulRefreshAt: '2030-06-01T00:00:00.000Z',
            });
        });

        it.each([
            ['is:pr A', 'is:pr B'],
            ['is:pr A', null],
            [null, 'is:pr B'],
        ] as const)(
            'silently replaces %s with %s, including overlapping pending IDs',
            async (from, to) => {
                if (from === null) delete storedData.preferences?.customQuery;
                vi.mocked(browser.storage.local.get).mockResolvedValue({
                    'prtracker-notify-on-first-run': true,
                });
                vi.mocked(fetchPullRequests)
                    .mockResolvedValueOnce(successfulFetch(replacement))
                    .mockResolvedValueOnce(
                        successfulFetch([...replacement, pullRequest(4)])
                    );

                await checkPullRequests(true, to);
                expect(storedData.pullRequests).toEqual(replacement);
                expect(storedData.oldPullRequests).toEqual(replacement);
                expect(storedData.pendingNotificationPullRequestIds).toEqual(
                    []
                );
                expect(storedData.snapshotQuery).toBeUndefined();
                expect(setBadgeText).toHaveBeenCalledWith('2');
                expect(createNotification).not.toHaveBeenCalled();

                vi.advanceTimersByTime(4000);
                await checkPullRequests(true, to);
                expect(createNotification).toHaveBeenCalledExactlyOnceWith(
                    undefined,
                    expect.objectContaining({
                        message: 'You have 1 new pull request!',
                    }),
                    false,
                    refreshSessionMatcher()
                );
            }
        );

        it.each(['is:pr A', '  is:pr A  '])(
            'keeps a legacy baseline when saving the same search "%s"',
            async (query) => {
                delete storedData.lastSuccessfulRefreshAt;
                delete storedData.pendingNotificationPullRequestIds;
                vi.mocked(fetchPullRequests).mockResolvedValue(
                    successfulFetch(replacement)
                );

                await checkPullRequests(true, query);

                expect(storedData.oldPullRequests).toEqual(replacement);
                expect(createNotification).toHaveBeenCalledExactlyOnceWith(
                    undefined,
                    expect.objectContaining({
                        message: 'You have 1 new pull request!',
                    }),
                    false,
                    refreshSessionMatcher()
                );
            }
        );

        it('does not retire a valid refresh or touch encrypted data on invalid input', async () => {
            const pending = deferred<ReturnType<typeof successfulFetch>>();
            vi.mocked(fetchPullRequests).mockReturnValueOnce(pending.promise);
            const active = checkPullRequests(true);
            await vi.waitFor(() =>
                expect(fetchPullRequests).toHaveBeenCalledOnce()
            );
            const before = structuredClone(storedData);
            vi.clearAllMocks();
            expect(await checkPullRequests(true, 'is:issue')).toMatchObject({
                status: 'invalid-query',
                reason: 'issue',
            });
            expect(checkPullRequests()).toBe(active);
            expect(storedData).toEqual(before);
            for (const fn of [
                decryptAppData,
                encryptAppData,
                decryptToken,
                fetchPullRequests,
                setBadgeText,
                createNotification,
                clearGitHubRateLimitCooldown,
                getActiveGitHubRateLimitCooldown,
            ])
                expect(fn).not.toHaveBeenCalled();
            pending.resolve(successfulFetch(replacement));
            await active;
            expect(storedData.pullRequests).toEqual(replacement);
        });

        it('switches A to B and back to A silently even outside the notification throttle', async () => {
            vi.mocked(fetchPullRequests)
                .mockResolvedValueOnce(successfulFetch(replacement))
                .mockResolvedValueOnce(successfulFetch(original));
            await checkPullRequests(true, 'is:pr B');
            vi.advanceTimersByTime(constants.NOTIFICATION_THROTTLE_MS);
            await checkPullRequests(true, 'is:pr A');

            expect(storedData.oldPullRequests).toEqual(original);
            expect(storedData.pendingNotificationPullRequestIds).toEqual([]);
            expect(createNotification).not.toHaveBeenCalled();
        });

        it('notifies after restoring a successful empty baseline without first-run opt-in', async () => {
            await checkPullRequests(true, 'is:pr B');
            expect(storedData.oldPullRequests).toEqual([]);
            expect(storedData.pendingNotificationPullRequestIds).toEqual([]);
            expect(storedData.lastSuccessfulRefreshAt).toBe(
                FIXED_TIME.toISOString()
            );
            expect(createNotification).not.toHaveBeenCalled();

            invalidatePullRequestSession();
            activatePullRequestSession();
            vi.mocked(fetchPullRequests).mockResolvedValue(
                successfulFetch([pullRequest(3)])
            );
            await checkPullRequests(true);
            expect(createNotification).toHaveBeenCalledExactlyOnceWith(
                undefined,
                expect.objectContaining({
                    message: 'You have 1 new pull request!',
                }),
                false,
                refreshSessionMatcher()
            );
        });

        it.each([
            { status: 'failure' },
            { status: 'interrupted', rateLimit: COOLDOWN },
        ] as const)(
            'retains A on B $status and silently commits B on a later implicit retry',
            async (result) => {
                const before = clone(storedData);
                vi.mocked(fetchPullRequests)
                    .mockResolvedValueOnce(result)
                    .mockResolvedValueOnce(successfulFetch(replacement));

                await checkPullRequests(true, 'is:pr B');
                expect(storedData).toEqual({
                    ...before,
                    preferences: {
                        ...before.preferences,
                        customQuery: 'is:pr B',
                    },
                    snapshotQuery: 'is:pr A',
                });
                expect(
                    await replayPendingPullRequestNotificationsForActiveSession()
                ).toBe('no-pending');
                expect(createNotification).not.toHaveBeenCalled();

                vi.advanceTimersByTime(60_000);
                await checkPullRequests(true);
                expect(storedData.oldPullRequests).toEqual(replacement);
                expect(storedData.pendingNotificationPullRequestIds).toEqual(
                    []
                );
                expect(createNotification).not.toHaveBeenCalled();
            }
        );

        it('publishes the complete replacement before replay can see overlapping pending IDs', async () => {
            storedData.snapshotQuery = 'previous';
            vi.mocked(fetchPullRequests).mockResolvedValue(
                successfulFetch(replacement)
            );
            // A separate replay can run as soon as the snapshot write finishes.
            const replay = vi.fn(
                replayPendingPullRequestNotificationsForActiveSession
            );
            vi.mocked(setBadgeText).mockImplementationOnce(async () => {
                await replay();
            });

            await checkPullRequests(true);

            expect(replay).toHaveResolvedWith('no-pending');
            expect(encryptAppData).toHaveBeenCalledOnce();
            expect(storedData.snapshotQuery).toBeUndefined();
            expect(storedData.pullRequests).toEqual(replacement);
            expect(storedData.oldPullRequests).toEqual(replacement);
            expect(storedData.pendingNotificationPullRequestIds).toEqual([]);
            expect(createNotification).not.toHaveBeenCalled();
        });

        it('keeps the old baseline if committing its replacement fails', async () => {
            storedData.snapshotQuery = 'previous';
            const before = clone(storedData);
            vi.mocked(fetchPullRequests).mockResolvedValue(
                successfulFetch(replacement)
            );
            vi.mocked(encryptAppData).mockRejectedValueOnce(
                new Error('storage unavailable')
            );

            await checkPullRequests(true);
            expect(storedData).toEqual(before);
            expect(setBadgeText).not.toHaveBeenCalled();
            expect(browser.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith(
                { type: 'SHOW_ERROR', message: 'storage unavailable' }
            );
            expect(createNotification).toHaveBeenCalledExactlyOnceWith(
                undefined,
                expect.objectContaining({ title: 'PR Tracker Error' }),
                false,
                refreshSessionMatcher()
            );
        });

        it('does not replay a replacement on re-enable, but replays later discoveries once', async () => {
            storedData.preferences = {
                customQuery: 'is:pr A',
                notificationsEnabled: false,
            };
            vi.mocked(createNotification).mockResolvedValueOnce('disabled');
            vi.mocked(fetchPullRequests)
                .mockResolvedValueOnce(successfulFetch(replacement))
                .mockResolvedValueOnce(
                    successfulFetch([...replacement, pullRequest(4)])
                );
            await checkPullRequests(true, 'is:pr B');
            expect(storedData.pendingNotificationPullRequestIds).toEqual([]);
            vi.advanceTimersByTime(4000);
            await checkPullRequests(true);
            expect(storedData.pendingNotificationPullRequestIds).toEqual([4]);

            await applyAppDataMutation(PASSWORD, {
                kind: 'set-notifications-enabled',
                enabled: true,
            });
            expect(
                await replayPendingPullRequestNotificationsForActiveSession()
            ).toBe('displayed');
            expect(
                await replayPendingPullRequestNotificationsForActiveSession()
            ).toBe('no-pending');
            expect(storedData.pendingNotificationPullRequestIds).toEqual([]);
        });

        it.each(['is:pr A', 'is:pr C'])(
            'ignores a late B and compares only with the committed owner when selecting %s',
            async (latest) => {
                const pending = deferred<ReturnType<typeof successfulFetch>>();
                const current = [...original, pullRequest(4)];
                vi.mocked(fetchPullRequests)
                    .mockReturnValueOnce(pending.promise)
                    .mockResolvedValueOnce(successfulFetch(current));

                const b = checkPullRequests(true, 'is:pr B');
                await vi.waitFor(() =>
                    expect(fetchPullRequests).toHaveBeenCalledOnce()
                );
                expect(storedData.snapshotQuery).toBe('is:pr A');
                const newest = checkPullRequests(true, latest);
                pending.resolve(successfulFetch(replacement));
                await Promise.all([b, newest]);

                expect(storedData.oldPullRequests).toEqual(current);
                expect(storedData.snapshotQuery).toBeUndefined();
                expect(storedData.pendingNotificationPullRequestIds).toEqual(
                    []
                );
                expect(setBadgeText).toHaveBeenCalledExactlyOnceWith('3');
                if (latest === 'is:pr A') {
                    // The two original pending PRs and one new discovery are all eligible.
                    expect(createNotification).toHaveBeenCalledExactlyOnceWith(
                        undefined,
                        expect.objectContaining({
                            message: 'You have 3 new pull requests!',
                        }),
                        false,
                        refreshSessionMatcher()
                    );
                } else {
                    expect(createNotification).not.toHaveBeenCalled();
                }
            }
        );
    });

    it('notifies only for IDs absent from a non-empty previous snapshot', async () => {
        storedData = appData({ oldPullRequests: [pullRequest(1)] });
        vi.mocked(fetchPullRequests).mockResolvedValue(
            successfulFetch([pullRequest(1), pullRequest(2), pullRequest(3)])
        );

        await checkPullRequests(true);

        expect(createNotification).toHaveBeenCalledWith(
            undefined,
            {
                type: 'basic',
                iconUrl: constants.NOTIFICATION_ICON,
                title: 'New Pull Requests',
                message: 'You have 2 new pull requests!',
            },
            false,
            refreshSessionMatcher()
        );
        expect(state.lastNewPRNotificationTime).toBe(FIXED_TIME.getTime());
    });

    it('persists newly discovered IDs when notification preference suppresses display', async () => {
        const current = [pullRequest(1), pullRequest(2)];
        storedData = appData({
            oldPullRequests: [pullRequest(1)],
            preferences: { notificationsEnabled: false },
        });
        vi.mocked(fetchPullRequests).mockResolvedValue(
            successfulFetch(current)
        );
        vi.mocked(createNotification).mockResolvedValueOnce('disabled');

        await checkPullRequests(true);

        expect(storedData.pullRequests).toEqual(current);
        expect(storedData.oldPullRequests).toEqual(current);
        expect(storedData.pendingNotificationPullRequestIds).toEqual([2]);
        expect(state.lastNewPRNotificationTime).toBe(0);
    });

    it('does not notify on first run by default', async () => {
        vi.mocked(fetchPullRequests).mockResolvedValue(
            successfulFetch([pullRequest(1)])
        );

        await checkPullRequests(true);

        expect(browser.storage.local.get).toHaveBeenCalledWith(
            'prtracker-notify-on-first-run'
        );
        expect(createNotification).not.toHaveBeenCalled();
        expect(storedData.pendingNotificationPullRequestIds).toEqual([]);
    });

    it('notifies on first run only when the separate local flag is true', async () => {
        vi.mocked(fetchPullRequests).mockResolvedValue(
            successfulFetch([pullRequest(1)])
        );
        vi.mocked(browser.storage.local.get).mockResolvedValue({
            'prtracker-notify-on-first-run': true,
        });

        await checkPullRequests(true);

        expect(createNotification).toHaveBeenCalledWith(
            undefined,
            expect.objectContaining({
                title: 'New Pull Requests',
                message: 'You have 1 new pull request!',
            }),
            false,
            refreshSessionMatcher()
        );
    });

    it('applies separately stored hidden IDs to the advanced old snapshot', async () => {
        const visible = pullRequest(1);
        const hidden = pullRequest(2);
        storedData = appData({ oldPullRequests: [visible] });
        vi.mocked(fetchPullRequests).mockResolvedValue(
            successfulFetch([visible, hidden])
        );
        vi.mocked(decryptHiddenPrIds).mockResolvedValue([2]);

        await checkPullRequests(true);

        expect(storedData.pullRequests.map(({ id }) => id)).toEqual([1, 2]);
        expect(storedData.pullRequests[0]).not.toHaveProperty('hidden');
        expect(storedData.pullRequests[1]).not.toHaveProperty('hidden');
        expect(storedData.oldPullRequests?.map(({ id }) => id)).toEqual([1, 2]);
        expect(storedData.oldPullRequests?.[0]).not.toHaveProperty('hidden');
        expect(storedData.oldPullRequests?.[1]).toHaveProperty('hidden', true);
    });

    it('advances the snapshot when the manager throttle suppresses a grouped notification', async () => {
        storedData = appData({ oldPullRequests: [pullRequest(1)] });
        const firstPrs = [pullRequest(1), pullRequest(2)];
        const throttledPrs = [...firstPrs, pullRequest(3), pullRequest(4)];
        vi.mocked(fetchPullRequests)
            .mockResolvedValueOnce(successfulFetch(firstPrs))
            .mockResolvedValueOnce(successfulFetch(throttledPrs))
            .mockResolvedValueOnce(successfulFetch(throttledPrs));

        await checkPullRequests(true);
        vi.advanceTimersByTime(5000);
        await checkPullRequests(true);

        expect(createNotification).toHaveBeenCalledTimes(1);
        expect(createNotification).toHaveBeenCalledWith(
            undefined,
            {
                type: 'basic',
                iconUrl: constants.NOTIFICATION_ICON,
                title: 'New Pull Requests',
                message: 'You have 1 new pull request!',
            },
            false,
            refreshSessionMatcher()
        );
        expect(storedData.pullRequests).toEqual(throttledPrs);
        expect(storedData.oldPullRequests).toEqual(throttledPrs);
        expect(storedData.lastUpdated).toBe(
            new Date(FIXED_TIME.getTime() + 5000).toISOString()
        );
        expect(setBadgeText).toHaveBeenLastCalledWith('4');
        expect(browser.runtime.sendMessage).toHaveBeenLastCalledWith({
            type: 'DATA_UPDATED',
            timestamp: FIXED_TIME.getTime() + 5000,
        });
        expect(encryptAppData).toHaveBeenCalledTimes(3);
        expect(storedData.pendingNotificationPullRequestIds).toEqual([3, 4]);

        // Once the display throttle expires, the durable pending IDs replay.
        vi.advanceTimersByTime(constants.NOTIFICATION_THROTTLE_MS - 5000);
        await checkPullRequests(true);

        expect(createNotification).toHaveBeenCalledTimes(2);
        expect(createNotification).toHaveBeenLastCalledWith(
            undefined,
            expect.objectContaining({
                title: 'New Pull Requests',
                message: 'You have 2 new pull requests!',
            }),
            false,
            refreshSessionMatcher()
        );
        expect(storedData.oldPullRequests).toEqual(throttledPrs);
        expect(storedData.pendingNotificationPullRequestIds).toEqual([]);
        expect(encryptAppData).toHaveBeenCalledTimes(5);
    });

    it('advances successful refresh state and retains pending IDs when notification delivery fails', async () => {
        const prs = [pullRequest(1), pullRequest(2)];
        storedData = appData({ oldPullRequests: [pullRequest(1)] });
        vi.mocked(fetchPullRequests).mockResolvedValue(successfulFetch(prs));
        vi.mocked(createNotification).mockResolvedValueOnce('failed');

        await checkPullRequests(true);

        expect(createNotification).toHaveBeenCalledOnce();
        expect(storedData.pullRequests).toEqual(prs);
        expect(storedData.oldPullRequests).toEqual(prs);
        expect(storedData.pendingNotificationPullRequestIds).toEqual([2]);
        expect(storedData.lastUpdated).toBe(FIXED_TIME.toISOString());
        expect(setBadgeText).toHaveBeenCalledWith('2');
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
            type: 'DATA_UPDATED',
            timestamp: FIXED_TIME.getTime(),
        });
        expect(encryptAppData).toHaveBeenCalledOnce();
        expect(vi.mocked(encryptAppData).mock.calls[0][0]).toEqual(storedData);
    });

    it.each([
        {
            label: 'manual caller during an automatic refresh',
            firstIsManual: false,
            secondIsManual: true,
        },
        {
            label: 'automatic caller during a manual refresh',
            firstIsManual: true,
            secondIsManual: false,
        },
        {
            label: 'second manual caller during a manual refresh',
            firstIsManual: true,
            secondIsManual: true,
        },
        {
            label: 'second automatic caller during an automatic refresh',
            firstIsManual: false,
            secondIsManual: false,
        },
    ])('reuses the active operation for $label', async (scenario) => {
        const fetchResult = deferred<ReturnType<typeof successfulFetch>>();
        vi.mocked(fetchPullRequests).mockReturnValue(fetchResult.promise);

        const firstRefresh = checkPullRequests(scenario.firstIsManual);
        await vi.waitFor(() => {
            expect(fetchPullRequests).toHaveBeenCalledOnce();
        });

        const secondRefresh = checkPullRequests(scenario.secondIsManual);

        expect(secondRefresh).toBe(firstRefresh);
        expect(fetchPullRequests).toHaveBeenCalledOnce();
        expect(state.isCheckingPRs).toBe(true);

        fetchResult.resolve(successfulFetch([pullRequest(1)]));
        await expect(
            Promise.all([firstRefresh, secondRefresh])
        ).resolves.toEqual([undefined, undefined]);
        expect(state.isCheckingPRs).toBe(false);
    });

    it.each([
        { manual: false, initial: undefined, next: 'is:pr B' },
        { manual: true, initial: 'is:pr A', next: 'is:pr B' },
        { manual: true, initial: 'is:pr A', next: null },
    ])(
        'retires $initial for $next while the first response is pending (manual=$manual)',
        async ({ manual, initial, next }) => {
            const pending = deferred<ReturnType<typeof successfulFetch>>();
            const save = vi.fn(async () => 1);
            vi.mocked(createDetailCacheCipher).mockResolvedValueOnce({
                load: async () => null,
                save,
            });
            vi.mocked(fetchPullRequests)
                .mockImplementationOnce(
                    async (_token, _user, _query, _notify, _session, cache) => {
                        cache!.record(
                            'https://api.github.com/repos/acme/repo/pulls/1',
                            new Response(null, { headers: { etag: '"v1"' } }),
                            pullRequest(1)
                        );
                        return pending.promise;
                    }
                )
                .mockResolvedValueOnce(successfulFetch([pullRequest(2)]));
            const a = checkPullRequests(manual, initial);
            await vi.waitFor(() =>
                expect(fetchPullRequests).toHaveBeenCalledOnce()
            );
            expect(checkPullRequests(true, initial ?? null)).toBe(a);
            const b = checkPullRequests(true, next);
            expect(checkPullRequests()).toBe(b);
            expect(checkPullRequests(true, next)).toBe(b);
            await vi.waitFor(() =>
                expect(storedData.preferences?.customQuery).toBe(
                    next ?? undefined
                )
            );
            expect(
                vi.mocked(fetchPullRequests).mock.calls[0][4]?.isValid()
            ).toBe(false);
            await applyAppDataMutation(PASSWORD, {
                kind: 'set-sort',
                sort: 'oldest',
            });
            pending.resolve(successfulFetch([pullRequest(1)]));
            await Promise.all([a, b]);
            expect(fetchPullRequests).toHaveBeenCalledTimes(2);
            expect(
                vi.mocked(fetchPullRequests).mock.calls.map((call) => call[2])
            ).toEqual([initial, next ?? undefined]);
            expect(storedData.preferences?.sort).toBe('oldest');
            expect(storedData.pullRequests).toEqual([pullRequest(2)]);
            expect(storedData.oldPullRequests).toEqual([pullRequest(2)]);
            expect(storedData.snapshotQuery).toBeUndefined();
            expect(setBadgeText).toHaveBeenCalledExactlyOnceWith('1');
            expect(save).not.toHaveBeenCalled();
            expect(createNotification).not.toHaveBeenCalled();
            expect(browser.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ type: 'DATA_UPDATED' })
            );
        }
    );

    it('coalesces A to B to C, skipping queued B and retaining the original snapshot on C failure', async () => {
        storedData = appData({
            preferences: { customQuery: 'is:pr A' },
            pullRequests: [pullRequest(7)],
            oldPullRequests: [pullRequest(7)],
            pendingNotificationPullRequestIds: [7],
            lastSuccessfulRefreshAt: '2029-12-31T00:00:00.000Z',
        });
        const original = clone(storedData);
        const pending = deferred<ReturnType<typeof successfulFetch>>();
        vi.mocked(fetchPullRequests)
            .mockReturnValueOnce(pending.promise)
            .mockResolvedValueOnce({ status: 'failure' });
        const a = checkPullRequests();
        await vi.waitFor(() =>
            expect(fetchPullRequests).toHaveBeenCalledOnce()
        );
        const b = checkPullRequests(true, 'is:pr B');
        await vi.waitFor(() =>
            expect(storedData.preferences?.customQuery).toBe('is:pr B')
        );
        const c = checkPullRequests(true, 'is:pr C');
        await vi.waitFor(() =>
            expect(storedData.preferences?.customQuery).toBe('is:pr C')
        );
        expect(fetch).toHaveBeenCalledOnce();
        pending.resolve(successfulFetch([pullRequest(3)]));
        await Promise.all([a, b, c]);
        expect(
            vi.mocked(fetchPullRequests).mock.calls.map((call) => call[2])
        ).toEqual(['is:pr A', 'is:pr C']);
        expect(storedData).toEqual({
            ...original,
            preferences: { customQuery: 'is:pr C' },
            snapshotQuery: 'is:pr A',
        });
        expect(setBadgeText).not.toHaveBeenCalled();
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
        expect(createNotification).not.toHaveBeenCalled();
    });

    it('rechecks A if B was superseded before the preference write could start', async () => {
        const pending = deferred<ReturnType<typeof successfulFetch>>();
        vi.mocked(fetchPullRequests)
            .mockReturnValueOnce(pending.promise)
            .mockResolvedValueOnce(successfulFetch([pullRequest(2)]));
        const a = checkPullRequests(true, 'is:pr A');
        await vi.waitFor(() =>
            expect(fetchPullRequests).toHaveBeenCalledOnce()
        );
        const b = checkPullRequests(true, 'is:pr B');
        const latest = checkPullRequests(true, 'is:pr A');
        pending.resolve(successfulFetch([pullRequest(1)]));
        await Promise.all([a, b, latest]);
        expect(
            vi.mocked(fetchPullRequests).mock.calls.map((call) => call[2])
        ).toEqual(['is:pr A', 'is:pr A']);
        expect(storedData.pullRequests).toEqual([pullRequest(2)]);
        expect(setBadgeText).toHaveBeenCalledOnce();
    });

    it('rejects a superseded snapshot at the final encryption guard and preserves a concurrent preference change', async () => {
        const encrypting = deferred<void>();
        const release = deferred<void>();
        storedData = appData({
            pullRequests: [pullRequest(7)],
            oldPullRequests: [pullRequest(7)],
            pendingNotificationPullRequestIds: [7],
            preferences: { customQuery: 'is:pr A' },
        });
        vi.mocked(encryptAppData).mockImplementationOnce(
            async (data, _password, beforeStore) => {
                encrypting.resolve();
                await release.promise;
                beforeStore?.();
                storedData = clone(data as AppData);
            }
        );
        vi.mocked(fetchPullRequests)
            .mockResolvedValueOnce(successfulFetch([pullRequest(1)]))
            .mockResolvedValueOnce({
                status: 'interrupted',
                rateLimit: COOLDOWN,
            });
        const a = checkPullRequests();
        await encrypting.promise;
        const b = checkPullRequests(true, 'is:pr B');
        const sort = applyAppDataMutation(PASSWORD, {
            kind: 'set-sort',
            sort: 'urgent',
        });
        release.resolve();
        await Promise.all([a, b, sort]);
        expect(storedData.preferences).toEqual({
            customQuery: 'is:pr B',
            sort: 'urgent',
        });
        expect(storedData.snapshotQuery).toBe('is:pr A');
        expect(storedData.pullRequests).toEqual([pullRequest(7)]);
        expect(storedData.oldPullRequests).toEqual([pullRequest(7)]);
        expect(storedData.pendingNotificationPullRequestIds).toEqual([7]);
        expect(createNotification).not.toHaveBeenCalled();
        expect(storedData.lastSuccessfulRefreshAt).toBeUndefined();
        expect(setBadgeText).not.toHaveBeenCalled();
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
        expect(persistGitHubRateLimitCooldown).toHaveBeenCalledExactlyOnceWith(
            COOLDOWN
        );
    });

    it('throttles equivalent requests but immediately accepts a different query and reset', async () => {
        await checkPullRequests(true, 'is:pr A');
        await checkPullRequests(true, 'is:pr A');
        await checkPullRequests(true);
        await checkPullRequests(true, 'is:pr B');
        await checkPullRequests(true, null);
        await checkPullRequests(true);
        await checkPullRequests();
        expect(
            vi.mocked(fetchPullRequests).mock.calls.map((call) => call[2])
        ).toEqual(['is:pr A', 'is:pr B', undefined]);
        expect(storedData.preferences?.customQuery).toBeUndefined();
    });

    it('saves a query under cooldown without associating it with the last dashboard snapshot', async () => {
        storedData.pullRequests = [pullRequest(2)];
        storedData.oldPullRequests = [pullRequest(2)];
        storedData.pendingNotificationPullRequestIds = [2];
        const original = clone(storedData);
        vi.mocked(getActiveGitHubRateLimitCooldown).mockResolvedValue(COOLDOWN);
        await checkPullRequests(true, 'is:pr B');
        expect(storedData).toEqual({
            ...original,
            preferences: { ...original.preferences, customQuery: 'is:pr B' },
            snapshotQuery: null,
        });
        await checkPullRequests(true, null);
        expect(storedData).toEqual(original);
        expect(fetch).not.toHaveBeenCalled();
        expect(clearGitHubRateLimitCooldown).not.toHaveBeenCalled();
        expect(setBadgeText).not.toHaveBeenCalled();
    });

    it('invalidates active and waiting queries together on session teardown', async () => {
        const pending = deferred<ReturnType<typeof successfulFetch>>();
        vi.mocked(fetchPullRequests).mockReturnValueOnce(pending.promise);
        const a = checkPullRequests(true, 'is:pr A');
        await vi.waitFor(() =>
            expect(fetchPullRequests).toHaveBeenCalledOnce()
        );
        const b = checkPullRequests(true, 'is:pr B');
        await vi.waitFor(() =>
            expect(storedData.preferences?.customQuery).toBe('is:pr B')
        );
        const original = clone(storedData);
        invalidatePullRequestSession();
        pending.resolve(successfulFetch([pullRequest(1)], COOLDOWN));
        await Promise.all([a, b]);
        expect(fetch).toHaveBeenCalledOnce();
        expect(storedData).toEqual(original);
        expect(setBadgeText).not.toHaveBeenCalled();
        expect(persistGitHubRateLimitCooldown).not.toHaveBeenCalled();
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
        expect(createNotification).not.toHaveBeenCalled();
    });

    it('starts a later refresh after successful in-flight cleanup', async () => {
        const firstFetch = deferred<ReturnType<typeof successfulFetch>>();
        vi.mocked(fetchPullRequests).mockReturnValueOnce(firstFetch.promise);

        const firstRefresh = checkPullRequests(true);
        await vi.waitFor(() => {
            expect(fetchPullRequests).toHaveBeenCalledOnce();
        });
        firstFetch.resolve(successfulFetch([pullRequest(1)]));
        await firstRefresh;

        vi.advanceTimersByTime(4000);
        vi.mocked(fetchPullRequests).mockResolvedValueOnce(
            successfulFetch([pullRequest(2)])
        );
        await checkPullRequests(true);

        expect(fetchPullRequests).toHaveBeenCalledTimes(2);
        expect(state.isCheckingPRs).toBe(false);
    });

    it('retires an old session refresh without allowing late side effects', async () => {
        const oldFetch = deferred<ReturnType<typeof successfulFetch>>();
        const originalData = clone(storedData);
        vi.mocked(fetchPullRequests).mockReturnValueOnce(oldFetch.promise);

        const oldRefresh = checkPullRequests(false);
        await vi.waitFor(() => {
            expect(fetchPullRequests).toHaveBeenCalledOnce();
        });
        const oldSession = vi.mocked(fetchPullRequests).mock.calls[0]?.[4];

        invalidatePullRequestSession();
        state.sessionPassword = null;

        expect(oldSession?.signal.aborted).toBe(true);
        expect(state.isCheckingPRs).toBe(false);
        expect(resetPullRequestManagerStateForTests()).toBe(true);
        await checkPullRequests(true);
        expect(fetchPullRequests).toHaveBeenCalledOnce();

        oldFetch.resolve(successfulFetch([pullRequest(1)]));
        await expect(oldRefresh).resolves.toBeUndefined();

        expect(storedData).toEqual(originalData);
        expect(setBadgeText).not.toHaveBeenCalled();
        expect(encryptAppData).not.toHaveBeenCalled();
        expect(createNotification).not.toHaveBeenCalled();
        expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: 'DATA_UPDATED' })
        );
    });

    it('lets a new session refresh while the retired operation settles without interference', async () => {
        const oldFetch = deferred<ReturnType<typeof successfulFetch>>();
        const newPrs = [pullRequest(9)];
        vi.mocked(fetchPullRequests)
            .mockReturnValueOnce(oldFetch.promise)
            .mockResolvedValueOnce(successfulFetch(newPrs));

        const oldRefresh = checkPullRequests(false);
        await vi.waitFor(() => {
            expect(fetchPullRequests).toHaveBeenCalledOnce();
        });

        invalidatePullRequestSession();
        state.sessionPassword = null;
        activatePullRequestSession();
        state.sessionPassword = 'new-session-password';
        const newRefresh = checkPullRequests(true);

        await expect(newRefresh).resolves.toBeUndefined();
        expect(fetchPullRequests).toHaveBeenCalledTimes(2);
        expect(storedData.pullRequests).toEqual(newPrs);
        expect(storedData.oldPullRequests).toEqual(newPrs);

        oldFetch.resolve(successfulFetch([pullRequest(1), pullRequest(2)]));
        await expect(oldRefresh).resolves.toBeUndefined();

        expect(storedData.pullRequests).toEqual(newPrs);
        expect(storedData.oldPullRequests).toEqual(newPrs);
        expect(setBadgeText).toHaveBeenCalledTimes(1);
        expect(state.isCheckingPRs).toBe(false);
    });

    it('refuses test-state reset during an active refresh and resets throttles after completion', async () => {
        const activeFetch = deferred<ReturnType<typeof successfulFetch>>();
        vi.mocked(fetchPullRequests).mockReturnValueOnce(activeFetch.promise);

        const refresh = checkPullRequests(true);
        await vi.waitFor(() => {
            expect(fetchPullRequests).toHaveBeenCalledOnce();
        });

        expect(resetPullRequestManagerStateForTests()).toBe(false);

        activeFetch.resolve(successfulFetch([pullRequest(1)]));
        await refresh;
        state.lastRefreshTime = FIXED_TIME.getTime();
        state.lastNewPRNotificationTime = FIXED_TIME.getTime();
        (globalThis as { _prTrackerLastManual?: number })._prTrackerLastManual =
            FIXED_TIME.getTime();

        expect(resetPullRequestManagerStateForTests()).toBe(true);
        expect(state.lastRefreshTime).toBe(0);
        expect(state.lastNewPRNotificationTime).toBe(0);
        expect(
            (globalThis as { _prTrackerLastManual?: number })
                ._prTrackerLastManual
        ).toBeUndefined();
    });

    it('shares a failed operation and permits a later refresh', async () => {
        const firstFetch = deferred<ReturnType<typeof successfulFetch>>();
        vi.mocked(fetchPullRequests).mockReturnValueOnce(firstFetch.promise);

        const firstRefresh = checkPullRequests(true);
        await vi.waitFor(() => {
            expect(fetchPullRequests).toHaveBeenCalledOnce();
        });
        const secondRefresh = checkPullRequests();
        expect(secondRefresh).toBe(firstRefresh);

        firstFetch.reject(new Error('GitHub unavailable'));
        await expect(
            Promise.all([firstRefresh, secondRefresh])
        ).resolves.toEqual([undefined, undefined]);
        expect(createNotification).toHaveBeenCalledTimes(1);
        expect(state.isCheckingPRs).toBe(false);

        vi.advanceTimersByTime(4000);
        vi.mocked(fetchPullRequests).mockResolvedValueOnce(
            successfulFetch([pullRequest(2)])
        );
        await checkPullRequests(true);

        expect(fetchPullRequests).toHaveBeenCalledTimes(2);
        expect(state.isCheckingPRs).toBe(false);
    });

    it('enforces automatic and manual refresh throttles with a frozen clock', async () => {
        await checkPullRequests();
        expect(fetchPullRequests).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(10_000);
        await checkPullRequests();
        expect(fetchPullRequests).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(constants.REFRESH_INTERVAL - 10_000);
        await checkPullRequests();
        expect(fetchPullRequests).toHaveBeenCalledTimes(2);

        await checkPullRequests(true);
        await checkPullRequests(true);
        expect(fetchPullRequests).toHaveBeenCalledTimes(3);
        vi.advanceTimersByTime(4000);
        await checkPullRequests(true);
        expect(fetchPullRequests).toHaveBeenCalledTimes(4);
    });

    it('restores a session password before polling', async () => {
        state.sessionPassword = null;
        vi.mocked(browser.storage.session.get).mockResolvedValue({
            sessionPassword: 'restored-password',
        });

        await checkPullRequests(true);

        expect(state.sessionPassword).toBe('restored-password');
        expect(decryptToken).toHaveBeenCalledWith('restored-password');
    });

    it('force-shows and publishes a missing-session error', async () => {
        state.sessionPassword = null;

        await checkPullRequests(true);

        const message =
            'Session expired or password missing. Please sign in again.';
        expect(createNotification).toHaveBeenCalledWith(
            undefined,
            {
                type: 'basic',
                iconUrl: constants.NOTIFICATION_ICON,
                title: 'PR Tracker Error',
                message,
            },
            true,
            refreshSessionMatcher()
        );
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
            type: 'SHOW_ERROR',
            message,
        });
        expect(decryptToken).not.toHaveBeenCalled();
        expect(state.isCheckingPRs).toBe(false);
    });

    it('returns silently when the encrypted token cannot be decrypted', async () => {
        vi.mocked(decryptToken).mockResolvedValue(null);

        await checkPullRequests(true);

        expect(fetch).not.toHaveBeenCalled();
        expect(createNotification).not.toHaveBeenCalled();
        expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
    });

    it('delegates a failed user lookup to API error handling and stops', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('Unauthorized', { status: 401 }))
        );

        await checkPullRequests(true);

        expect(handleApiError).toHaveBeenCalledWith(
            expect.objectContaining({ status: 401 }),
            expect.any(Function),
            'User info fetch',
            refreshSessionMatcher()
        );
        expect(fetchPullRequests).not.toHaveBeenCalled();
        expect(persistGitHubRateLimitCooldown).not.toHaveBeenCalled();
    });

    it('persists a required user-request cooldown before stopping', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('rate limited', { status: 429 }))
        );
        vi.mocked(handleApiError).mockResolvedValue({
            message: 'GitHub API rate limit exceeded.',
            isRateLimit: true,
            isAuth: false,
            rateLimit: COOLDOWN,
        });

        await checkPullRequests(true);

        expect(persistGitHubRateLimitCooldown).toHaveBeenCalledWith(COOLDOWN);
        expect(fetchPullRequests).not.toHaveBeenCalled();
        expect(setBadgeText).not.toHaveBeenCalled();
        expect(encryptAppData).not.toHaveBeenCalled();
    });

    it('reports unexpected polling failures to the notification and popup paths', async () => {
        vi.mocked(fetchPullRequests).mockRejectedValue(
            new Error('GitHub unavailable')
        );

        await checkPullRequests(true);

        expect(createNotification).toHaveBeenCalledWith(
            undefined,
            {
                type: 'basic',
                iconUrl: constants.NOTIFICATION_ICON,
                title: 'PR Tracker Error',
                message: 'GitHub unavailable',
            },
            false,
            refreshSessionMatcher()
        );
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
            type: 'SHOW_ERROR',
            message: 'GitHub unavailable',
        });
        expect(state.isCheckingPRs).toBe(false);
    });
});
