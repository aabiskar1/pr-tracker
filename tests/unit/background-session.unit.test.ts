import browser from 'webextension-polyfill';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { constants } from '../../src/background/state';
import { createPeriodicAlarm, setupAlarms } from '@/src/background/alarms';
import {
    activatePullRequestSession,
    checkPullRequests,
    invalidatePullRequestSession,
    resetPullRequestManagerStateAfterAccountReset,
} from '@/src/background/prManager';
import {
    clearNotificationThrottle,
    setBadgeText,
} from '@/src/background/notifications';
import {
    applyAppDataMutation,
    parseAppDataMutation,
    waitForAppDataMutations,
} from '@/src/background/appDataStore';
import type { AppDataMutation } from '../../src/types';
import { replayPendingPullRequestNotificationsForActiveSession } from '@/src/background/notificationReplay';
import {
    clearDetailCacheStorage,
    clearSecureStorage,
} from '@/src/services/secureStorage';
import { waitForDetailCacheWrites } from '@/src/background/detailCache';

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {
            onInstalled: { addListener: vi.fn() },
            onConnect: { addListener: vi.fn() },
            onMessage: { addListener: vi.fn() },
            sendMessage: vi.fn(async () => undefined),
        },
        storage: {
            session: {
                get: vi.fn(async () => ({})),
                set: vi.fn(async () => undefined),
                remove: vi.fn(async () => undefined),
            },
            local: {
                set: vi.fn(async () => undefined),
            },
        },
        alarms: {
            getAll: vi.fn(async () => []),
            create: vi.fn(),
            clear: vi.fn(async () => true),
        },
        action: {
            setBadgeBackgroundColor: vi.fn(async () => undefined),
        },
        browserAction: {
            setBadgeBackgroundColor: vi.fn(async () => undefined),
        },
        notifications: {
            getAll: vi.fn(async () => ({})),
            clear: vi.fn(async () => true),
        },
    },
}));

vi.mock('@/src/background/prManager', () => ({
    activatePullRequestSession: vi.fn(),
    checkPullRequests: vi.fn(async () => undefined),
    invalidatePullRequestSession: vi.fn(),
    resetPullRequestManagerStateAfterAccountReset: vi.fn(),
}));

vi.mock('@/src/background/notifications', () => ({
    clearNotificationThrottle: vi.fn(),
    resetNotificationThrottleForTests: vi.fn(),
    setBadgeText: vi.fn(async () => undefined),
}));

vi.mock('@/src/background/alarms', () => ({
    setupAlarms: vi.fn(),
    createPeriodicAlarm: vi.fn(),
}));

vi.mock('@/src/background/appDataStore', () => ({
    applyAppDataMutation: vi.fn(async () => undefined),
    parseAppDataMutation: vi.fn(),
    waitForAppDataMutations: vi.fn(async () => undefined),
}));

vi.mock('@/src/background/notificationReplay', () => ({
    replayPendingPullRequestNotificationsForActiveSession: vi.fn(async () =>
        Promise.resolve('no-pending')
    ),
}));

vi.mock('@/src/services/secureStorage', () => ({
    clearSecureStorage: vi.fn(async () => undefined),
    clearDetailCacheStorage: vi.fn(async () => undefined),
}));

vi.mock('@/src/background/detailCache', () => ({
    waitForDetailCacheWrites: vi.fn(async () => undefined),
}));

type MessageListener = (
    message: unknown,
    sender: unknown,
    sendResponse: (response?: boolean | object) => void
) => true;

const loadBackground = async () => {
    vi.stubGlobal('defineBackground', (initialize: () => void) => initialize());
    await import('../../entrypoints/background');
    return vi.mocked(browser.runtime.onMessage.addListener).mock
        .calls[0][0] as unknown as MessageListener;
};

const deferred = <T>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
};

describe('background remembered-session wiring', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2030-06-07T08:09:10.000Z'));
        vi.mocked(browser.storage.session.get).mockResolvedValue({});
        vi.mocked(browser.alarms.getAll).mockResolvedValue([]);
        vi.mocked(browser.runtime.sendMessage).mockResolvedValue(undefined);
        vi.mocked(applyAppDataMutation).mockResolvedValue({
            pullRequests: [],
            oldPullRequests: [],
            lastUpdated: '2030-06-07T08:09:10.000Z',
            preferences: {},
        });
        vi.mocked(parseAppDataMutation).mockImplementation(
            (value) => value as AppDataMutation
        );
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it.each([
        {
            label: 'without a timestamp',
            stored: {
                sessionPassword: 'remembered-password',
                rememberPasswordFlag: true,
            },
        },
        {
            label: 'with a malformed ignored timestamp',
            stored: {
                sessionPassword: 'remembered-password',
                rememberPasswordFlag: true,
                rememberedAt: 'not-a-date',
            },
        },
    ])(
        'restores a valid remembered session $label and creates a fresh 12-hour alarm',
        async ({ stored }) => {
            vi.mocked(browser.storage.session.get).mockResolvedValue(stored);
            await loadBackground();
            const { state } = await import('../../src/background/state');

            await vi.waitFor(() => {
                expect(state.sessionPassword).toBe('remembered-password');
                expect(state.rememberPassword).toBe(true);
            });
            expect(browser.alarms.create).toHaveBeenCalledWith(
                constants.PASSWORD_EXPIRY_ALARM,
                {
                    when:
                        new Date('2030-06-07T08:09:10.000Z').getTime() +
                        12 * 60 * 60 * 1000,
                }
            );
        }
    );

    it.each([
        [3, false],
        [3, true],
        [6, false],
        [6, true],
    ] as const)(
        'restores quiet count %i and deferred delivery %s in the same session read',
        async (quiet, retryDelivery) => {
            const checkedAt = Date.now() - 7 * 60_000;
            const schedule = {
                anchor: checkedAt,
                checkedAt,
                quiet,
                retryDelivery,
            };
            vi.mocked(browser.storage.session.get).mockResolvedValue({
                sessionPassword: 'remembered-password',
                rememberPasswordFlag: true,
                prTrackerPolling: schedule,
            });
            vi.mocked(browser.alarms.getAll).mockResolvedValue([
                {
                    name: constants.PASSWORD_EXPIRY_ALARM,
                    scheduledTime: Date.now() + 60_000,
                },
                { name: constants.ALARM_NAME, scheduledTime: Date.now() },
            ]);
            await loadBackground();
            await vi.mocked(setupAlarms).mock.calls[0]![0];
            const { state } = await import('../../src/background/state');
            expect(browser.storage.session.get).toHaveBeenCalledOnce();
            expect(state.lastRefreshTime).toBe(checkedAt);
            expect(state.polling).toEqual({
                ...schedule,
                quiet: 3,
                retryDelivery: false,
            });
            expect(createPeriodicAlarm).not.toHaveBeenCalled();
            expect(
                replayPendingPullRequestNotificationsForActiveSession
            ).toHaveBeenCalledTimes(retryDelivery ? 1 : 0);
            expect(browser.storage.session.set).toHaveBeenCalledTimes(
                retryDelivery ? 1 : 0
            );
        }
    );

    it('restores the password and a missing alarm independently of a malformed schedule', async () => {
        vi.mocked(browser.storage.session.get).mockResolvedValue({
            sessionPassword: 'remembered-password',
            rememberPasswordFlag: true,
            prTrackerPolling: { quiet: 99 },
        });
        await loadBackground();
        await vi.mocked(setupAlarms).mock.calls[0]![0];
        const { state } = await import('../../src/background/state');
        expect(state.polling).toBeUndefined();
        expect(state.rememberPassword).toBe(true);
        expect(createPeriodicAlarm).toHaveBeenCalledOnce();
        expect(
            replayPendingPullRequestNotificationsForActiveSession
        ).toHaveBeenCalledOnce();
    });

    it('does not recreate the expiry alarm when one already exists', async () => {
        vi.mocked(browser.storage.session.get).mockResolvedValue({
            sessionPassword: 'remembered-password',
            rememberPasswordFlag: true,
        });
        vi.mocked(browser.alarms.getAll).mockResolvedValue([
            { name: constants.PASSWORD_EXPIRY_ALARM },
        ]);
        await loadBackground();
        const { state } = await import('../../src/background/state');

        await vi.waitFor(() => {
            expect(state.sessionPassword).toBe('remembered-password');
        });
        expect(browser.alarms.create).not.toHaveBeenCalledWith(
            constants.PASSWORD_EXPIRY_ALARM,
            expect.anything()
        );
    });

    it('does not restore a remembered password after explicit session invalidation', async () => {
        const rememberedRead = deferred<Record<string, unknown>>();
        vi.mocked(browser.storage.session.get).mockReturnValueOnce(
            rememberedRead.promise
        );
        const listener = await loadBackground();
        const { state } = await import('../../src/background/state');
        vi.mocked(invalidatePullRequestSession).mockImplementationOnce(() => {
            state.sessionGeneration += 1;
            state.sessionLocked = true;
        });
        const sendResponse = vi.fn();

        listener({ type: 'CLEAR_SESSION' }, {}, sendResponse);
        rememberedRead.resolve({
            sessionPassword: 'stale-remembered-password',
            prTrackerPolling: {
                anchor: Date.now(),
                checkedAt: Date.now(),
                quiet: 3,
                retryDelivery: false,
            },
            rememberPasswordFlag: true,
        });

        await vi.waitFor(() => {
            expect(sendResponse).toHaveBeenCalledWith(true);
        });
        expect(state.sessionPassword).toBeNull();
        expect(state.polling).toBeUndefined();
        expect(state.rememberPassword).toBe(false);
        expect(browser.alarms.create).not.toHaveBeenCalledWith(
            constants.PASSWORD_EXPIRY_ALARM,
            expect.anything()
        );
    });

    it.each([
        {},
        { sessionPassword: 'password-without-flag' },
        { sessionPassword: 42, rememberPasswordFlag: true },
        { sessionPassword: 'password', rememberPasswordFlag: 'yes' },
    ])(
        'rejects incomplete or malformed remembered state %#',
        async (stored) => {
            vi.mocked(browser.storage.session.get).mockResolvedValue(stored);
            await loadBackground();
            const { state } = await import('../../src/background/state');

            await vi.waitFor(() => {
                expect(browser.storage.session.get).toHaveBeenCalled();
            });
            expect(state.sessionPassword).toBeNull();
            expect(state.rememberPassword).toBe(false);
            expect(browser.alarms.create).not.toHaveBeenCalledWith(
                constants.PASSWORD_EXPIRY_ALARM,
                expect.anything()
            );
        }
    );

    it('stores remembered session state and schedules expiry exactly 12 hours after SET_PASSWORD', async () => {
        const listener = await loadBackground();
        const sendResponse = vi.fn();

        const result = listener(
            {
                type: 'SET_PASSWORD',
                password: 'remembered-password',
                remember: true,
            },
            {},
            sendResponse
        );
        const { state } = await import('../../src/background/state');

        expect(result).toBe(true);
        expect(state.sessionPassword).toBe('remembered-password');
        expect(state.rememberPassword).toBe(true);
        expect(browser.storage.session.set).toHaveBeenCalledWith({
            sessionPassword: 'remembered-password',
            rememberPasswordFlag: true,
            prTrackerPolling: null,
        });
        expect(browser.alarms.create).toHaveBeenCalledWith(
            constants.PASSWORD_EXPIRY_ALARM,
            {
                when:
                    new Date('2030-06-07T08:09:10.000Z').getTime() +
                    12 * 60 * 60 * 1000,
            }
        );
        expect(createPeriodicAlarm).toHaveBeenCalledOnce();
        expect(sendResponse).toHaveBeenCalledWith(true);
        expect(activatePullRequestSession).toHaveBeenCalledOnce();
        expect(
            replayPendingPullRequestNotificationsForActiveSession
        ).toHaveBeenCalledOnce();
    });

    it('routes a validated app-data mutation through the background owner', async () => {
        const listener = await loadBackground();
        const { state } = await import('../../src/background/state');
        state.sessionPassword = 'active-password';
        const sendResponse = vi.fn();
        const mutation: AppDataMutation = {
            kind: 'set-sort',
            sort: 'oldest',
        };

        listener({ type: 'UPDATE_APP_DATA', mutation }, {}, sendResponse);

        await vi.waitFor(() => {
            expect(sendResponse).toHaveBeenCalledWith(true);
        });
        expect(parseAppDataMutation).toHaveBeenCalledWith(mutation);
        expect(applyAppDataMutation).toHaveBeenCalledWith(
            'active-password',
            mutation
        );
    });

    it('replays pending notifications after enabling the preference without refreshing GitHub', async () => {
        const listener = await loadBackground();
        const { state } = await import('../../src/background/state');
        state.sessionPassword = 'active-password';
        const sendResponse = vi.fn();
        const mutation: AppDataMutation = {
            kind: 'set-notifications-enabled',
            enabled: true,
        };
        vi.mocked(parseAppDataMutation).mockReturnValueOnce(mutation);

        listener({ type: 'UPDATE_APP_DATA', mutation }, {}, sendResponse);

        await vi.waitFor(() => {
            expect(sendResponse).toHaveBeenCalledWith(true);
        });
        expect(
            replayPendingPullRequestNotificationsForActiveSession
        ).toHaveBeenCalledOnce();
        expect(checkPullRequests).not.toHaveBeenCalled();
    });

    it('answers CHECK_PRS only after the background refresh operation completes', async () => {
        const completion = deferred<void>();
        vi.mocked(checkPullRequests).mockReturnValueOnce(completion.promise);
        const listener = await loadBackground();
        const sendResponse = vi.fn();

        listener(
            {
                type: 'CHECK_PRS',
                password: 'active-password',
                manual: true,
                customQuery: 'is:pr org:acme',
            },
            {},
            sendResponse
        );

        expect(checkPullRequests).toHaveBeenCalledWith(true, 'is:pr org:acme');
        expect(sendResponse).not.toHaveBeenCalled();

        completion.resolve();
        await vi.waitFor(() => {
            expect(sendResponse).toHaveBeenCalledWith(true);
        });
    });

    it.each([null, undefined])(
        'passes through the CHECK_PRS query selection %s',
        async (customQuery) => {
            const listener = await loadBackground();
            const respond = vi.fn();
            listener(
                {
                    type: 'CHECK_PRS',
                    manual: true,
                    ...(customQuery === undefined ? {} : { customQuery }),
                },
                {},
                respond
            );
            expect(checkPullRequests).toHaveBeenCalledExactlyOnceWith(
                true,
                customQuery
            );
            await vi.waitFor(() => expect(respond).toHaveBeenCalledWith(true));
        }
    );

    it.each([42, '  '])(
        'rejects an invalid query %s without replacing the current refresh',
        async (customQuery) => {
            const listener = await loadBackground();
            const respond = vi.fn();
            listener(
                { type: 'CHECK_PRS', manual: true, customQuery },
                {},
                respond
            );
            expect(respond).toHaveBeenCalledWith(false);
            expect(checkPullRequests).not.toHaveBeenCalled();
        }
    );

    it('rejects invalid or unauthenticated app-data mutation messages', async () => {
        const listener = await loadBackground();
        const { state } = await import('../../src/background/state');
        const sendResponse = vi.fn();
        vi.mocked(parseAppDataMutation).mockReturnValueOnce(null);

        listener(
            { type: 'UPDATE_APP_DATA', mutation: { kind: 'arbitrary' } },
            {},
            sendResponse
        );
        expect(sendResponse).toHaveBeenLastCalledWith(false);

        state.sessionPassword = null;
        listener(
            {
                type: 'UPDATE_APP_DATA',
                mutation: { kind: 'set-sort', sort: 'oldest' },
            },
            {},
            sendResponse
        );
        expect(sendResponse).toHaveBeenLastCalledWith(false);
        expect(applyAppDataMutation).not.toHaveBeenCalled();
    });

    it('keeps a non-remembered password only in memory and clears prior remembered state', async () => {
        const listener = await loadBackground();
        const sendResponse = vi.fn();

        listener(
            {
                type: 'SET_PASSWORD',
                password: 'memory-only-password',
                remember: false,
            },
            {},
            sendResponse
        );
        const { state } = await import('../../src/background/state');

        expect(state.sessionPassword).toBe('memory-only-password');
        expect(state.rememberPassword).toBe(false);
        expect(browser.storage.session.set).not.toHaveBeenCalled();
        expect(browser.storage.session.remove).toHaveBeenCalledWith([
            'sessionPassword',
            'rememberPasswordFlag',
            'prTrackerPolling',
        ]);
        expect(browser.alarms.clear).toHaveBeenCalledWith(
            constants.PASSWORD_EXPIRY_ALARM
        );
        expect(sendResponse).toHaveBeenCalledWith(true);
    });

    it('reads a valid remembered password from session storage on request', async () => {
        vi.mocked(browser.storage.session.get).mockResolvedValue({
            sessionPassword: 'stored-password',
            rememberPasswordFlag: true,
        });
        const listener = await loadBackground();
        const sendResponse = vi.fn();

        listener({ type: 'GET_REMEMBERED_PASSWORD' }, {}, sendResponse);

        await vi.waitFor(() => {
            expect(sendResponse).toHaveBeenCalledWith({
                hasRememberedPassword: true,
                previewPort: expect.stringMatching(
                    /^pr-tracker-refresh-preview:/
                ),
                password: 'stored-password',
            });
        });
    });

    it('clears memory, session storage, expiry, and refresh alarms for CLEAR_SESSION', async () => {
        const listener = await loadBackground();
        const { state } = await import('../../src/background/state');
        state.sessionPassword = 'active-password';
        state.rememberPassword = true;
        const sendResponse = vi.fn();

        listener({ type: 'CLEAR_SESSION' }, {}, sendResponse);

        expect(state.sessionPassword).toBeNull();
        expect(state.rememberPassword).toBe(false);
        expect(invalidatePullRequestSession).toHaveBeenCalledOnce();
        expect(browser.storage.session.remove).toHaveBeenCalledWith([
            'sessionPassword',
            'rememberPasswordFlag',
            'prTrackerPolling',
        ]);
        expect(browser.alarms.clear).toHaveBeenCalledWith(
            constants.PASSWORD_EXPIRY_ALARM
        );
        expect(browser.alarms.clear).toHaveBeenCalledWith(constants.ALARM_NAME);
        await vi.waitFor(() => {
            expect(sendResponse).toHaveBeenCalledWith(true);
        });
        expect(waitForAppDataMutations).toHaveBeenCalledOnce();
        expect(waitForDetailCacheWrites).toHaveBeenCalledOnce();
        expect(clearDetailCacheStorage).toHaveBeenCalledOnce();
    });

    it('does not acknowledge CLEAR_SESSION until storage, alarms, and queued writes settle', async () => {
        const storageRemoval = deferred<void>();
        const expiryAlarm = deferred<boolean>();
        const refreshAlarm = deferred<boolean>();
        const queuedWrites = deferred<void>();
        const queuedCacheWrites = deferred<void>();
        vi.mocked(browser.storage.session.remove).mockReturnValueOnce(
            storageRemoval.promise
        );
        vi.mocked(browser.alarms.clear)
            .mockReturnValueOnce(expiryAlarm.promise)
            .mockReturnValueOnce(refreshAlarm.promise);
        vi.mocked(waitForAppDataMutations).mockReturnValueOnce(
            queuedWrites.promise
        );
        vi.mocked(waitForDetailCacheWrites).mockReturnValueOnce(
            queuedCacheWrites.promise
        );
        const listener = await loadBackground();
        const sendResponse = vi.fn();

        listener({ type: 'CLEAR_SESSION' }, {}, sendResponse);

        expect(invalidatePullRequestSession).toHaveBeenCalledOnce();
        expect(sendResponse).not.toHaveBeenCalled();

        storageRemoval.resolve();
        expiryAlarm.resolve(true);
        refreshAlarm.resolve(true);
        await Promise.resolve();
        expect(sendResponse).not.toHaveBeenCalled();

        queuedWrites.resolve();
        await Promise.resolve();
        expect(sendResponse).not.toHaveBeenCalled();
        queuedCacheWrites.resolve();
        await vi.waitFor(() => {
            expect(sendResponse).toHaveBeenCalledWith(true);
        });
    });

    it('fully resets account state in the background while leaving unrelated local storage untouched', async () => {
        vi.mocked(browser.notifications.getAll).mockResolvedValueOnce({
            'new-pr': {
                type: 'basic',
                iconUrl: 'icon.png',
                title: 'New PR',
                message: 'Review requested',
            },
            'auth-error': {
                type: 'basic',
                iconUrl: 'icon.png',
                title: 'Authentication error',
                message: 'Sign in again',
            },
        });
        const listener = await loadBackground();
        const { state } = await import('../../src/background/state');
        state.sessionPassword = 'active-password';
        state.rememberPassword = true;
        const sendResponse = vi.fn();

        listener({ type: 'RESET_ACCOUNT' }, {}, sendResponse);

        expect(state.sessionPassword).toBeNull();
        expect(state.rememberPassword).toBe(false);
        expect(invalidatePullRequestSession).toHaveBeenCalledOnce();
        await vi.waitFor(() => {
            expect(sendResponse).toHaveBeenCalledWith(true);
        });
        expect(waitForAppDataMutations).toHaveBeenCalledOnce();
        expect(waitForDetailCacheWrites).toHaveBeenCalledOnce();
        expect(clearDetailCacheStorage).toHaveBeenCalledOnce();
        expect(clearSecureStorage).toHaveBeenCalledOnce();
        expect(
            resetPullRequestManagerStateAfterAccountReset
        ).toHaveBeenCalledOnce();
        expect(clearNotificationThrottle).toHaveBeenCalledOnce();
        expect(setBadgeText).toHaveBeenCalledWith('');
        expect(browser.notifications.clear).toHaveBeenCalledTimes(2);
        expect(browser.notifications.clear).toHaveBeenCalledWith('new-pr');
        expect(browser.notifications.clear).toHaveBeenCalledWith('auth-error');
        expect(browser.storage.local.set).not.toHaveBeenCalled();
    });

    it('does not acknowledge RESET_ACCOUNT until queued writes settle before account storage is cleared', async () => {
        const queuedWrites = deferred<void>();
        vi.mocked(waitForAppDataMutations).mockReturnValueOnce(
            queuedWrites.promise
        );
        const listener = await loadBackground();
        const sendResponse = vi.fn();

        listener({ type: 'RESET_ACCOUNT' }, {}, sendResponse);

        await Promise.resolve();
        expect(clearSecureStorage).not.toHaveBeenCalled();
        expect(sendResponse).not.toHaveBeenCalled();

        queuedWrites.resolve();
        await vi.waitFor(() => {
            expect(clearSecureStorage).toHaveBeenCalledOnce();
            expect(sendResponse).toHaveBeenCalledWith(true);
        });
    });

    it('reports RESET_ACCOUNT failure when account storage cannot be cleared', async () => {
        vi.mocked(clearSecureStorage).mockRejectedValueOnce(
            new Error('storage unavailable')
        );
        const listener = await loadBackground();
        const sendResponse = vi.fn();

        listener({ type: 'RESET_ACCOUNT' }, {}, sendResponse);

        await vi.waitFor(() => {
            expect(sendResponse).toHaveBeenCalledWith(false);
        });
        expect(
            resetPullRequestManagerStateAfterAccountReset
        ).not.toHaveBeenCalled();
        expect(clearNotificationThrottle).not.toHaveBeenCalled();
        expect(setBadgeText).not.toHaveBeenCalled();
    });
});
