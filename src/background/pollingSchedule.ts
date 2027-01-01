import browser from 'webextension-polyfill';
import { readSchedule, type PollingSchedule } from './pollingPolicy';
import {
    replayPendingPullRequestNotificationsForActiveSession,
    type PendingNotificationReplayResult,
} from './notificationReplay';
import { state } from './state';

export const POLLING_KEY = 'prTrackerPolling';

export function restorePolling(value: unknown) {
    state.polling = readSchedule(value, Date.now());
    state.lastRefreshTime = state.polling?.checkedAt ?? 0;
}

// Serialise the small session record so a reset always follows any write
// already dispatched by a retiring refresh. Never store PR or query data here.
let writes = Promise.resolve();

export function waitForPollingWrites() {
    return writes;
}

export function setPolling(schedule?: PollingSchedule): Promise<void> {
    if (state.polling === schedule) return writes;
    state.polling = schedule;
    if (!state.rememberPassword) return writes;

    writes = writes.then(async () => {
        if (schedule && state.polling !== schedule) return;
        try {
            if (schedule)
                await browser.storage.session.set({ [POLLING_KEY]: schedule });
            else await browser.storage.session.remove(POLLING_KEY);
        } catch {
            // The encrypted snapshot has its own commit. Fall back to the
            // ordinary cadence and discard any older deadline if possible.
            if (state.polling === schedule) state.polling = undefined;
            if (schedule)
                await browser.storage.session
                    .remove(POLLING_KEY)
                    .catch(() => undefined);
            else
                await browser.storage.session
                    .set({ [POLLING_KEY]: null })
                    .catch(() => undefined);
        }
    });
    return writes;
}

export function needsDeliveryRetry(result: PendingNotificationReplayResult) {
    return (
        result === 'failed' ||
        result === 'manager-throttled' ||
        result === 'throttled'
    );
}

// Pending IDs stay encrypted. A single hint lets a quiet alarm retry a
// deferred delivery without opening every snapshot on every worker wake.
export async function replayForActiveSession() {
    const schedule = state.polling;
    const result =
        await replayPendingPullRequestNotificationsForActiveSession();
    if (schedule && state.polling === schedule && result !== 'invalidated') {
        const retryDelivery = needsDeliveryRetry(result);
        if (schedule.retryDelivery !== retryDelivery)
            await setPolling({ ...schedule, retryDelivery });
    }
}
