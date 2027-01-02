import browser from 'webextension-polyfill';
import {
    decryptToken,
    decryptAppData,
    decryptHiddenPrIds,
} from '../services/secureStorage';
import { validateCustomQuery, type QueryError } from '../utils/customQuery';
import type { AppData, SearchAction } from '../types';
import { fetchPullRequests, handleApiError } from './api';
import { createNotification, setBadgeText } from './notifications';
import { state, constants } from './state';
import {
    finishPreview,
    resetPreviews,
    startPreview,
    isActivePreview,
    reportProgress,
    isPreviewSession,
} from './refreshPreview';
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
    type SearchPage,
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
    publishing?: boolean;
    stop: () => void;
    settled: Promise<void | QueryError>;
    promise: Promise<void | QueryError>;
};

let inFlightRefresh: InFlightRefresh | null = null;
// Cancellation releases popup callers immediately. Later network work still
// waits for dispatched requests and their cooldown writes.
let draining: Promise<unknown> | undefined;
const DISCOVERY_LIFETIME_MS = 60_000;
type Discovery = {
    id: string;
    page: SearchPage;
    user: { login: string; avatar_url: string };
    expires: number;
};
let discovery: Discovery | undefined;

export async function cancelRefresh(port: unknown, id: unknown) {
    const job = inFlightRefresh;
    if (
        !job ||
        job.publishing ||
        !isPreviewSession(port) ||
        !isActivePreview(id)
    )
        return false;
    inFlightRefresh = null;
    state.isCheckingPRs = false;
    draining = job.settled;
    job.controller.abort();
    job.stop();
    finishPreview(false);
    delete manualThrottle._prTrackerLastManual;
    // Save or Reset can still be encrypting. Preserve the requested selection
    // even if Cancel invalidated that write. Only a custom query needs a pause.
    if (
        job.query !== undefined &&
        (job.query !== null || !job.started) &&
        state.sessionPassword
    ) {
        const saving = saveCustomQuery(
            state.sessionPassword,
            job.query,
            () => state.sessionGeneration === job.generation,
            () => setPolling(),
            job.query ? { id: crypto.randomUUID() } : undefined
        );
        // A due alarm must not read the old preference while the pause encrypts.
        draining = Promise.allSettled([job.settled, saving]);
        await saving;
    }
    return true;
}

// The one-use ID is inside encrypted preferences. Claim it under the same
// mutation queue as Save and Reset, including after a worker restart.
export async function resolveSearchHold(
    port: unknown,
    id: unknown,
    action: SearchAction
) {
    if (!isPreviewSession(port) || !state.sessionPassword || inFlightRefresh)
        return false;
    let claimed: string | undefined;
    const valid = () => isPreviewSession(port) && !inFlightRefresh;
    await updateEncryptedAppData(
        state.sessionPassword,
        (data) => {
            const preferences = data.preferences;
            const hold = preferences?.searchHold;
            if (!preferences?.customQuery || !hold || hold.id !== id) return;
            if ((hold.matches === undefined) !== (action === 'resume')) return;
            claimed = preferences.customQuery;
            if (action === 'pause')
                preferences.searchHold = { id: crypto.randomUUID() };
            else {
                delete preferences.searchHold;
                if (action === 'continue')
                    preferences.largeSearchAccepted = true;
            }
        },
        { isValid: valid, shouldWrite: () => !!claimed }
    );
    if (!claimed || !valid()) return false;
    const reuse =
        discovery &&
        discovery.id === id &&
        performance.now() < discovery.expires
            ? discovery
            : undefined;
    discovery = undefined;
    if (action !== 'pause') {
        resetRefreshThrottles();
        await checkPullRequests(true, claimed, undefined, reuse);
    }
    return true;
}

function retireInFlightRefresh(): void {
    resetPreviews();
    discovery = undefined;
    draining = undefined;
    const retiredRefresh = inFlightRefresh;
    if (!retiredRefresh) return;

    retiredRefresh.controller.abort();
    retiredRefresh.stop();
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
    scheduledTime?: number,
    reuse?: Discovery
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

    const controller = new AbortController();
    const stopped = Promise.withResolvers<void>();
    const requests = new GitHubRequests();
    const sessionIsCurrent = () =>
        state.sessionGeneration === generation && !state.sessionLocked;
    const refreshSession: RefreshSessionContext = {
        signal: controller.signal,
        isValid: () => sessionIsCurrent() && inFlightRefresh === job,
        requests,
        onProgress: reportProgress,
        firstPage: reuse?.page,
    };
    const priorSettlement = previous?.settled ?? draining;
    draining = undefined;
    const job: InFlightRefresh = {
        controller,
        generation,
        manual: isManualRefresh,
        scheduledTime,
        query: customQueryFromMsg,
        requests,
        stop: stopped.resolve,
        settled: Promise.resolve().then(() =>
            coordinateRefresh(
                job,
                previous,
                refreshSession,
                sessionIsCurrent,
                priorSettlement,
                reuse
            )
        ),
        promise: stopped.promise,
    };
    job.promise = Promise.race([job.settled, stopped.promise]).finally(() => {
        if (inFlightRefresh === job) {
            finishPreview(requests.outcome === 'success');
            inFlightRefresh = null;
            state.isCheckingPRs = false;
        }
    });
    state.isCheckingPRs = true;
    inFlightRefresh = job;
    previous?.controller.abort();
    previous?.stop();
    if (customQueryFromMsg !== undefined) discovery = undefined;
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
    sessionIsCurrent: () => boolean,
    priorSettlement: Promise<unknown> | undefined,
    reuse?: Discovery
): Promise<void | QueryError> {
    const started = performance.now();
    const { requests, query } = job;
    try {
        // Save the preference immediately, but wait for the previous job's
        // cooldown even if this write fails or a third selection retires us.
        const [prior, saved] = await Promise.allSettled([
            priorSettlement,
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
        if (saved.value?.preferences?.searchHold) {
            requests.outcome = 'suppressed';
            return;
        }
        if (job.query)
            session.requireConfirmation =
                saved.value?.preferences?.largeSearchAccepted !== true;
        if (saved.value?.hasCards) delete session.onPullRequest;
        return await runPullRequestCheck(
            job,
            saved.value?.changed || replacedQuery,
            session,
            reuse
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
    refreshSession: RefreshSessionContext,
    reuse?: Discovery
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
            if (job.query && appData.preferences?.searchHold) {
                requests.outcome = 'suppressed';
                return;
            }
            refreshSession.requireConfirmation =
                !!job.query &&
                appData.preferences?.largeSearchAccepted !== true;
            const add = startPreview(job.query, refreshSession.isValid);
            if (!appData.pullRequests?.length)
                refreshSession.onPullRequest = add;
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

        let user = reuse?.user;
        if (!user) {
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
                if (errorInfo.rateLimit)
                    requests.cooldown = errorInfo.rateLimit;
                if (requests.cooldown) requests.outcome = 'interrupted';
                return;
            }

            user = await userResponse.json();
        }
        if (!user) return;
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
        if (result.status !== 'confirmation')
            requests.cooldown ??= result.rateLimit;
        assertRefreshSessionValid(refreshSession);
        if (result.status === 'confirmation') {
            if (!job.query) return;
            const id = crypto.randomUUID();
            await saveCustomQuery(
                sessionPassword,
                job.query,
                refreshSession.isValid,
                () => setPolling(),
                { id, matches: result.page.totalCount }
            );
            assertRefreshSessionValid(refreshSession);
            discovery = {
                id,
                page: result.page,
                user: { login: user.login, avatar_url: user.avatar_url },
                expires: performance.now() + DISCOVERY_LIFETIME_MS,
            };
            requests.outcome = 'suppressed';
            return;
        }
        if (result.status !== 'success') {
            requests.outcome = result.status;
            return;
        }
        reportProgress({ stage: 'finish' });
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
            {
                isValid: refreshSession.isValid,
                // The browser storage write cannot be withdrawn after dispatch.
                beforeStore: () => {
                    job.publishing = true;
                },
            }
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
