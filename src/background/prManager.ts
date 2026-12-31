import browser from 'webextension-polyfill';
import {
    decryptToken,
    decryptAppData,
    decryptHiddenPrIds,
} from '../services/secureStorage';
import type { AppData } from '../types';
import { fetchPullRequests, handleApiError } from './api';
import { createNotification, setBadgeText } from './notifications';
import { state, constants } from './state';
import { GitHubRequests } from './githubRequests';
import { saveCustomQuery, updateEncryptedAppData } from './appDataStore';
import { createDetailCache, type DetailCache } from './detailCache';
import {
    clearGitHubRateLimitCooldown,
    formatGitHubCooldownTime,
    getActiveGitHubRateLimitCooldown,
    persistGitHubRateLimitCooldown,
} from './githubRateLimit';
import {
    assertRefreshSessionValid,
    isRefreshSessionInvalidated,
    type RefreshSessionContext,
} from './refreshSession';
import {
    advancePullRequestNotificationState,
    replayPendingPullRequestNotifications,
} from './notificationReplay';

type InFlightRefresh = {
    controller: AbortController;
    generation: number;
    manual: boolean;
    query: string | null | undefined;
    requests: GitHubRequests;
    promise: Promise<void>;
};

let inFlightRefresh: InFlightRefresh | null = null;

function retireInFlightRefresh(): void {
    const retiredRefresh = inFlightRefresh;
    if (!retiredRefresh) return;

    retiredRefresh.controller.abort();
    if (inFlightRefresh === retiredRefresh) {
        inFlightRefresh = null;
        state.isCheckingPRs = false;
    }
}

export function activatePullRequestSession(): void {
    state.sessionGeneration += 1;
    state.sessionLocked = false;
    retireInFlightRefresh();
    resetRefreshThrottles();
}

export function invalidatePullRequestSession(): void {
    state.sessionGeneration += 1;
    state.sessionLocked = true;
    retireInFlightRefresh();
}

export function resetPullRequestManagerStateForTests(): boolean {
    if (inFlightRefresh || state.isCheckingPRs) return false;

    resetPullRequestManagerStateAfterAccountReset();
    return true;
}

export function resetPullRequestManagerStateAfterAccountReset(): void {
    resetRefreshThrottles();
    state.lastNewPRNotificationTime = 0;
}

// Keep the popup/manual and periodic throttles independent. A change of
// search invalidates both, but never overrides a GitHub cooldown.
function resetRefreshThrottles(): void {
    state.lastRefreshTime = 0;
    delete manualThrottle._prTrackerLastManual;
}

const manualThrottle = globalThis as { _prTrackerLastManual?: number };

function isThrottled(manual: boolean): boolean {
    return manual
        ? Date.now() - (manualThrottle._prTrackerLastManual ?? 0) < 4000
        : Date.now() - state.lastRefreshTime < constants.REFRESH_INTERVAL;
}

export function checkPullRequests(
    isManualRefresh = false,
    customQueryFromMsg?: string | null
): Promise<void> {
    if (state.sessionLocked) {
        console.log('Session is locked, skipping PR check');
        return Promise.resolve();
    }

    const generation = state.sessionGeneration;
    const previous = inFlightRefresh;
    // An omitted query follows the latest selection. Null explicitly selects
    // the default dashboard. Resolve implicit queries before the first GET.
    if (
        previous?.generation === generation &&
        (customQueryFromMsg === undefined ||
            previous.query === customQueryFromMsg)
    ) {
        previous.manual ||= isManualRefresh;
        return previous.promise;
    }

    const controller = previous?.controller ?? new AbortController();
    const requests = new GitHubRequests();
    const sessionIsCurrent = () =>
        state.sessionGeneration === generation && !state.sessionLocked;
    const refreshSession = {
        signal: controller.signal,
        isValid: () => sessionIsCurrent() && inFlightRefresh === job,
        requests,
    };
    const job: InFlightRefresh = {
        controller,
        generation,
        manual: isManualRefresh,
        query: customQueryFromMsg,
        requests,
        // Defer until the new owner is visible to the storage and request guards.
        promise: Promise.resolve()
            .then(() =>
                coordinateRefresh(
                    job,
                    previous,
                    refreshSession,
                    sessionIsCurrent
                )
            )
            .finally(() => {
                if (inFlightRefresh === job) {
                    inFlightRefresh = null;
                    state.isCheckingPRs = false;
                }
            }),
    };
    state.isCheckingPRs = true;
    inFlightRefresh = job;
    return job.promise;
}

async function coordinateRefresh(
    job: InFlightRefresh,
    previous: InFlightRefresh | null,
    session: RefreshSessionContext,
    sessionIsCurrent: () => boolean
): Promise<void> {
    const started = performance.now();
    const { requests, query } = job;
    try {
        // Save the preference immediately, but wait for the previous job's
        // cooldown even if this write fails or a third selection retires us.
        const [prior, saved] = await Promise.allSettled([
            previous?.promise,
            query === undefined
                ? false
                : requireSessionPassword(session).then((password) =>
                      saveCustomQuery(password, query, session.isValid)
                  ),
        ]);
        assertRefreshSessionValid(session);
        if (saved.status === 'rejected') throw saved.reason;
        if (prior.status === 'rejected' && previous?.requests.cooldown)
            throw prior.reason;

        // A rapid A → B → A can retire B before its preference write.
        const replacedQuery =
            previous?.query !== undefined && previous.query !== query;
        await runPullRequestCheck(job, saved.value || replacedQuery, session);
    } catch (error) {
        if (!isRefreshSessionInvalidated(error, session)) throw error;
        requests.outcome = 'cancelled';
    } finally {
        // A query change revokes publication, not the account's cooldown.
        await requests.settle();
        if (sessionIsCurrent() && requests.cooldown)
            await persistGitHubRateLimitCooldown(requests.cooldown);
        console.debug('PR refresh', {
            outcome: requests.outcome,
            durationMs: Math.round(performance.now() - started),
            counts: requests.counts,
            remaining: requests.remaining,
            completed: requests.completed,
            unstarted: requests.unstarted,
            cooldown: requests.cooldown?.classification,
        });
    }
}

async function requireSessionPassword(
    refreshSession: RefreshSessionContext
): Promise<string> {
    assertRefreshSessionValid(refreshSession);
    if (!state.sessionPassword) {
        const data = await browser.storage.session.get(['sessionPassword']);
        assertRefreshSessionValid(refreshSession);
        if (typeof data.sessionPassword === 'string')
            state.sessionPassword = data.sessionPassword;
    }
    if (!state.sessionPassword)
        throw new Error(
            'Session expired or password missing. Please sign in again.'
        );
    return state.sessionPassword;
}

async function runPullRequestCheck(
    job: InFlightRefresh,
    queryChanged: boolean,
    refreshSession: RefreshSessionContext
): Promise<void> {
    const refreshStarted = performance.now();
    const { requests } = job;
    let detailCache: DetailCache | undefined;
    console.log('Starting PR check');
    const sessionNotification = (
        id: string | undefined,
        options: {
            type: 'basic';
            iconUrl: string;
            title: string;
            message: string;
        },
        forceShow = false
    ) => {
        return createNotification(id, options, forceShow, refreshSession).then(
            () => undefined
        );
    };

    const activeCooldown = await getActiveGitHubRateLimitCooldown();
    assertRefreshSessionValid(refreshSession);
    if (queryChanged) resetRefreshThrottles();
    requests.outcome = 'suppressed';
    if (activeCooldown) {
        if (job.manual) {
            const resetTime = formatGitHubCooldownTime(
                activeCooldown.nextAllowedAt
            );
            browser.runtime.sendMessage({
                type: 'SHOW_ERROR',
                message: `GitHub rate limited until ${resetTime}. Showing cached pull requests.`,
            });
        }
        return;
    }

    if (isThrottled(job.manual)) return;

    try {
        let sessionPassword: string;
        try {
            sessionPassword = await requireSessionPassword(refreshSession);
        } catch {
            assertRefreshSessionValid(refreshSession);
            const message =
                'Session expired or password missing. Please sign in again.';
            await sessionNotification(
                undefined,
                {
                    type: 'basic',
                    iconUrl: constants.NOTIFICATION_ICON,
                    title: 'PR Tracker Error',
                    message,
                },
                true
            );
            assertRefreshSessionValid(refreshSession);
            browser.runtime.sendMessage({ type: 'SHOW_ERROR', message });
            return;
        }
        assertRefreshSessionValid(refreshSession);

        if (job.query === undefined) {
            const appData = await decryptAppData<AppData>(sessionPassword);
            assertRefreshSessionValid(refreshSession);
            if (appData === null)
                throw new Error('Failed to load saved search.');
            job.query = appData.preferences?.customQuery ?? null;
        }
        // Commit the throttle only once equivalent callers can identify this job.
        if (job.manual) manualThrottle._prTrackerLastManual = Date.now();
        if (!job.manual || queryChanged) state.lastRefreshTime = Date.now();
        requests.outcome = 'failure';
        const token = await decryptToken(sessionPassword);
        assertRefreshSessionValid(refreshSession);
        if (!token) {
            console.log(
                'Could not decrypt token - session may not be established yet'
            );
            return; // Silently return without showing error - user will authenticate when they open the popup
        }

        // Get user info
        const userResponse = await requests.get(
            'user',
            'https://api.github.com/user',
            token,
            refreshSession
        );
        assertRefreshSessionValid(refreshSession);
        if (!userResponse) return;
        if (!userResponse.ok) {
            console.error(
                `User info fetch failed with status: ${userResponse.status}`
            );
            const errorInfo = await handleApiError(
                userResponse,
                sessionNotification,
                'User info fetch',
                refreshSession
            );
            assertRefreshSessionValid(refreshSession);
            if (errorInfo.rateLimit) requests.cooldown = errorInfo.rateLimit;
            if (requests.cooldown) requests.outcome = 'interrupted';
            return;
        }

        const user = await userResponse.json();
        assertRefreshSessionValid(refreshSession);
        if (typeof user.login === 'string') {
            try {
                detailCache = await createDetailCache(
                    sessionPassword,
                    token,
                    user.login,
                    refreshSession
                );
            } catch (error) {
                if (isRefreshSessionInvalidated(error, refreshSession))
                    throw error;
            }
        }

        assertRefreshSessionValid(refreshSession);
        const result = await fetchPullRequests(
            token,
            user,
            job.query ?? undefined,
            sessionNotification,
            refreshSession,
            detailCache
        );
        requests.cooldown ??= result.rateLimit;
        assertRefreshSessionValid(refreshSession);
        if (result.status !== 'success') {
            requests.outcome = result.status;
            return;
        }
        const uniquePRs = result.pullRequests;
        if (!requests.cooldown) await clearGitHubRateLimitCooldown();
        assertRefreshSessionValid(refreshSession);

        const refreshedData = await updateEncryptedAppData(
            sessionPassword,
            (appData) => {
                if ((appData.preferences?.customQuery ?? null) !== job.query)
                    throw new Error('The saved search changed during refresh.');
                delete appData.snapshotQuery;
                appData.pullRequests = uniquePRs;
                appData.lastUpdated = new Date().toISOString();
                // Commit the successful check together with its complete PR snapshot.
                appData.lastSuccessfulRefreshAt = appData.lastUpdated;
            },
            { isValid: refreshSession.isValid }
        );
        assertRefreshSessionValid(refreshSession);

        requests.outcome = 'success';
        await setBadgeText(uniquePRs.length ? String(uniquePRs.length) : '');
        assertRefreshSessionValid(refreshSession);
        try {
            await detailCache?.persist();
        } catch (error) {
            if (isRefreshSessionInvalidated(error, refreshSession)) throw error;
        }
        assertRefreshSessionValid(refreshSession);

        // Notify popup about data update
        try {
            assertRefreshSessionValid(refreshSession);
            await browser.runtime.sendMessage({
                type: 'DATA_UPDATED',
                timestamp: Date.now(),
            });
            assertRefreshSessionValid(refreshSession);
            console.log('Sent DATA_UPDATED message to popup');
        } catch (error) {
            if (isRefreshSessionInvalidated(error, refreshSession)) {
                throw error;
            }
            // Popup might not be open, which is fine
            console.log(
                'Could not send DATA_UPDATED message (popup may be closed)'
            );
        }

        // Handle notifications - check for new PRs
        const oldPrs = refreshedData.oldPullRequests ?? [];

        // Compare old and current PRs for new ones
        const oldPrIds = new Set(oldPrs.map((pr) => pr.id));
        const newPrs = uniquePRs.filter((pr) => !oldPrIds.has(pr.id));

        // Merge hidden status from decoupled storage (source of truth)
        let hiddenPrIds = new Set<number>();
        try {
            const ids = await decryptHiddenPrIds(sessionPassword);
            assertRefreshSessionValid(refreshSession);
            if (ids && ids.length > 0) {
                hiddenPrIds = new Set(ids);
            }
        } catch (error) {
            if (isRefreshSessionInvalidated(error, refreshSession)) {
                throw error;
            }
            console.error(
                'Failed to load hidden PR IDs from secure storage:',
                error
            );
        }

        uniquePRs.forEach((pr) => {
            if (hiddenPrIds.has(pr.id)) {
                pr.hidden = true;
            }
        });

        // Determine whether to notify on first run if enabled
        let notifyOnFirstRun = false;
        if (oldPrs.length === 0 && newPrs.length === uniquePRs.length) {
            // Check preference flag (default false)
            const pref = await browser.storage.local.get(
                'prtracker-notify-on-first-run'
            );
            assertRefreshSessionValid(refreshSession);
            notifyOnFirstRun = pref['prtracker-notify-on-first-run'] === true;
        }

        try {
            await advancePullRequestNotificationState(
                sessionPassword,
                uniquePRs,
                notifyOnFirstRun,
                refreshSession
            );
            assertRefreshSessionValid(refreshSession);
            console.log(
                'Updated oldPullRequests and pending notification state in encrypted storage'
            );
        } catch (error) {
            if (isRefreshSessionInvalidated(error, refreshSession)) {
                throw error;
            }
            console.error(
                'Failed to update oldPullRequests and pending notification state:',
                error
            );
            return;
        }

        await replayPendingPullRequestNotifications(
            sessionPassword,
            refreshSession
        );
        assertRefreshSessionValid(refreshSession);
        if (detailCache)
            detailCache.metrics.refreshMs = performance.now() - refreshStarted;
    } catch (error) {
        if (isRefreshSessionInvalidated(error, refreshSession)) {
            requests.outcome = 'cancelled';
            return;
        }
        console.error('Error checking pull requests');
        const message =
            error instanceof Error
                ? error.message
                : 'Unknown error occurred while checking pull requests.';
        await createNotification(
            undefined,
            {
                type: 'basic',
                iconUrl: constants.NOTIFICATION_ICON,
                title: 'PR Tracker Error',
                message,
            },
            false,
            refreshSession
        );
        if (!refreshSession.isValid()) return;
        browser.runtime.sendMessage({ type: 'SHOW_ERROR', message });
    }
}
