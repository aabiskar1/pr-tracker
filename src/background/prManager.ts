import browser from 'webextension-polyfill';
import {
    decryptToken,
    decryptAppData,
    decryptHiddenPrIds,
} from '../services/secureStorage';
import { validateCustomQuery, type QueryError } from '../utils/customQuery';
import type { AppData } from '../types';
import { fetchPullRequests, handleApiError } from './api';
import { createNotification, setBadgeText } from './notifications';
import { state, constants } from './state';
import { finishPreview, resetPreviews, startPreview } from './refreshPreview';
import { GitHubRequests } from './githubRequests';
import {
    nextQuietChecks,
    readSchedule,
    type PollingSchedule,
} from './pollingPolicy';
import { needsDeliveryRetry, setPolling } from './pollingSchedule';
import {
    sameTrackingQuery,
    saveCustomQuery,
    updateEncryptedAppData,
} from './appDataStore';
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
    scheduledTime?: number;
    started?: boolean;
    query: string | null | undefined;
    requests: GitHubRequests;
    promise: Promise<void | QueryError>;
};

let inFlightRefresh: InFlightRefresh | null = null;

function retireInFlightRefresh(): void {
    resetPreviews();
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
    void setPolling();
    resetRefreshThrottles();
}

export function invalidatePullRequestSession(): void {
    state.sessionGeneration += 1;
    state.sessionLocked = true;
    retireInFlightRefresh();
    void setPolling();
}

export function resetPullRequestManagerStateForTests(): boolean {
    if (inFlightRefresh || state.isCheckingPRs) return false;

    resetPullRequestManagerStateAfterAccountReset();
    return true;
}

export function resetPullRequestManagerStateAfterAccountReset(): void {
    resetRefreshThrottles();
    void setPolling();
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
    const last = manual
        ? manualThrottle._prTrackerLastManual
        : state.lastRefreshTime;
    if (!last) return false;
    const elapsed = Date.now() - last;
    return (
        elapsed >= 0 && elapsed < (manual ? 4000 : constants.REFRESH_INTERVAL)
    );
}

export function checkPullRequests(
    isManualRefresh = false,
    customQueryFromMsg?: string | null,
    scheduledTime?: number
): Promise<void | QueryError> {
    // Reject before joining or retiring another refresh, starting a preview or saving.
    if (typeof customQueryFromMsg === 'string') {
        const error = validateCustomQuery(customQueryFromMsg);
        if (error) return Promise.resolve(error);
    }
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
            sameTrackingQuery(previous.query, customQueryFromMsg))
    ) {
        if (isManualRefresh && !previous.manual) {
            previous.manual = true;
            if (previous.started)
                manualThrottle._prTrackerLastManual = Date.now();
        }
        return previous.promise;
    }

    // Do not install a fresh-popup no-op that could absorb a due alarm.
    if (
        !previous &&
        !isManualRefresh &&
        customQueryFromMsg === undefined &&
        scheduledTime === undefined &&
        isThrottled(false)
    )
        return Promise.resolve();

    const controller = previous?.controller ?? new AbortController();
    const requests = new GitHubRequests();
    const sessionIsCurrent = () =>
        state.sessionGeneration === generation && !state.sessionLocked;
    const refreshSession: RefreshSessionContext = {
        signal: controller.signal,
        isValid: () => sessionIsCurrent() && inFlightRefresh === job,
        requests,
    };
    const job: InFlightRefresh = {
        controller,
        generation,
        manual: isManualRefresh,
        scheduledTime,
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
                    finishPreview(requests.outcome === 'success');
                    inFlightRefresh = null;
                    state.isCheckingPRs = false;
                }
            }),
    };
    state.isCheckingPRs = true;
    inFlightRefresh = job;
    // Explicit selections retire the previous stream immediately, even while
    // the preference write or an older request's cooldown is still settling.
    if (job.query !== undefined)
        refreshSession.onPullRequest = startPreview(
            job.query,
            refreshSession.isValid
        );
    return job.promise;
}

async function coordinateRefresh(
    job: InFlightRefresh,
    previous: InFlightRefresh | null,
    session: RefreshSessionContext,
    sessionIsCurrent: () => boolean
): Promise<void | QueryError> {
    const started = performance.now();
    const { requests, query } = job;
    try {
        // Save the preference immediately, but wait for the previous job's
        // cooldown even if this write fails or a third selection retires us.
        const [prior, saved] = await Promise.allSettled([
            previous?.promise,
            query === undefined
                ? undefined
                : requireSessionPassword(session).then((password) =>
                      saveCustomQuery(password, query, session.isValid, () =>
                          setPolling()
                      )
                  ),
        ]);
        assertRefreshSessionValid(session);
        if (saved.status === 'rejected') throw saved.reason;
        if (prior.status === 'rejected' && previous?.requests.cooldown)
            throw prior.reason;

        // A rapid A → B → A can retire B before its preference write.
        const replacedQuery =
            previous?.query !== undefined &&
            !sameTrackingQuery(previous.query, query);
        if (saved.value?.hasCards) delete session.onPullRequest;
        return await runPullRequestCheck(
            job,
            saved.value?.changed || replacedQuery,
            session
        );
    } catch (error) {
        if (!isRefreshSessionInvalidated(error, session)) throw error;
        requests.outcome = 'cancelled';
    } finally {
        // A query change revokes publication, not the account's cooldown.
        await requests.settle();
        if (sessionIsCurrent() && requests.cooldown)
            await persistGitHubRateLimitCooldown(requests.cooldown);
        if (session.isValid() && requests.cooldown) state.lastRefreshTime = 0;
        if (
            session.isValid() &&
            (requests.outcome === 'failure' ||
                requests.outcome === 'interrupted' ||
                requests.cooldown)
        )
            await setPolling();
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

async function notifyOnFirstRun(): Promise<boolean> {
    const pref = await browser.storage.local.get(
        'prtracker-notify-on-first-run'
    );
    return pref['prtracker-notify-on-first-run'] === true;
}

async function runPullRequestCheck(
    job: InFlightRefresh,
    queryChanged: boolean,
    refreshSession: RefreshSessionContext
): Promise<void | QueryError> {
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
        state.lastRefreshTime = 0;
        await setPolling();
        assertRefreshSessionValid(refreshSession);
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

    // Scheduled checks have already passed the alarm gate. Applying the
    // popup throttle from completion here could skip a whole extra tick.
    if (job.scheduledTime === undefined && isThrottled(job.manual)) return;
    requests.outcome = 'failure';
    const previousSchedule = readSchedule(state.polling, Date.now());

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
            // Older empty preferences represent the default dashboard.
            job.query = appData.preferences?.customQuery || null;
            if (job.query !== null) {
                const error = validateCustomQuery(job.query);
                if (error) {
                    requests.outcome = 'suppressed';
                    return error;
                }
            }
            if (!appData.pullRequests?.length)
                refreshSession.onPullRequest = startPreview(
                    job.query,
                    refreshSession.isValid
                );
        }
        // A non-scheduled attempt can replace an extended deadline early.
        if (job.scheduledTime === undefined) await setPolling();
        assertRefreshSessionValid(refreshSession);
        // Commit the throttle only once equivalent callers can identify this job.
        if (job.manual) manualThrottle._prTrackerLastManual = Date.now();
        if (!job.manual || queryChanged) state.lastRefreshTime = Date.now();
        job.started = true;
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

        let quiet: PollingSchedule['quiet'] = null;
        let checkedAt = 0;
        await updateEncryptedAppData(
            sessionPassword,
            async (appData) => {
                if ((appData.preferences?.customQuery || null) !== job.query)
                    throw new Error('The saved search changed during refresh.');

                const hidden = new Set(
                    await decryptHiddenPrIds(sessionPassword)
                );
                assertRefreshSessionValid(refreshSession);
                const comparison = uniquePRs.map((pr) =>
                    hidden.has(pr.id) ? { ...pr, hidden: true } : pr
                );
                quiet = nextQuietChecks(
                    previousSchedule,
                    appData,
                    uniquePRs,
                    job.manual
                        ? 'manual'
                        : job.scheduledTime === undefined
                          ? 'popup'
                          : 'scheduled',
                    requests.needsFollowUp
                );
                const hadPending =
                    appData.pendingNotificationPullRequestIds?.length;
                await advancePullRequestNotificationState(
                    appData,
                    comparison,
                    notifyOnFirstRun
                );
                assertRefreshSessionValid(refreshSession);
                // A worker may stop between the encrypted commit and replay.
                // Retire a stale "nothing pending" hint first.
                if (
                    !hadPending &&
                    appData.pendingNotificationPullRequestIds?.length
                )
                    await setPolling();
                delete appData.snapshotQuery;
                appData.pullRequests = uniquePRs;
                checkedAt = Date.now();
                appData.lastUpdated = new Date(checkedAt).toISOString();
                appData.lastSuccessfulRefreshAt = appData.lastUpdated;
            },
            { isValid: refreshSession.isValid }
        );
        assertRefreshSessionValid(refreshSession);

        requests.outcome = 'success';
        state.lastRefreshTime = checkedAt;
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

        const delivery = await replayPendingPullRequestNotifications(
            sessionPassword,
            refreshSession
        );
        assertRefreshSessionValid(refreshSession);
        if (!requests.cooldown) {
            const schedule = {
                anchor: job.scheduledTime ?? checkedAt,
                checkedAt,
                quiet: job.manual && quiet !== null ? 0 : quiet,
                retryDelivery: needsDeliveryRetry(delivery),
            };
            await setPolling(schedule);
            // A manual caller can join even while the session write is pending.
            if (refreshSession.isValid() && job.manual && schedule.quiet)
                await setPolling({ ...schedule, quiet: 0 });
        }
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
