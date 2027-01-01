import browser from 'webextension-polyfill';
import { checkPullRequests, invalidatePullRequestSession } from './prManager';
import { state, constants } from './state';
import { SessionStorageSchema } from '../services/storageSchemas';
import {
    POLLING_KEY,
    replayForActiveSession,
    waitForPollingWrites,
} from './pollingSchedule';
import { alarmDecision } from './pollingPolicy';

export function setupAlarms(ready?: Promise<void>) {
    // Handle alarm
    browser.alarms.onAlarm.addListener(async (alarm) => {
        if (alarm.name === constants.ALARM_NAME) {
            const generation = state.sessionGeneration;
            await ready;
            if (state.sessionLocked || state.sessionGeneration !== generation)
                return;
            if (!state.sessionPassword && state.rememberPassword) {
                const result = await browser.storage.session.get([
                    'sessionPassword',
                ]);
                if (
                    state.sessionGeneration !== generation ||
                    state.sessionLocked
                ) {
                    return;
                }
                const parsed = SessionStorageSchema.safeParse(result);
                if (parsed.success && parsed.data.sessionPassword) {
                    state.sessionPassword = parsed.data.sessionPassword;
                }
            }
            if (!state.sessionPassword) return;

            // Decide before entering the coordinator. A skipped alarm cannot
            // become an in-flight job that satisfies a popup or manual request.
            const decision = alarmDecision(
                state.polling,
                alarm.scheduledTime,
                Date.now(),
                state.lastRefreshTime
            );
            if (decision.action === 'refresh') {
                await checkPullRequests(false, undefined, decision.tick);
            } else {
                if (decision.action === 'align')
                    createPeriodicAlarm(decision.when);
                if (state.polling?.retryDelivery && !state.isCheckingPRs)
                    await replayForActiveSession();
            }
        } else if (alarm.name === constants.PASSWORD_EXPIRY_ALARM) {
            // Clear the session password when expiry alarm triggers
            invalidatePullRequestSession();
            state.sessionPassword = null;
            state.rememberPassword = false;
            await browser.storage.session.remove([
                'sessionPassword',
                'rememberPasswordFlag',
                POLLING_KEY,
            ]);
            await waitForPollingWrites();
            // Clear the alarm
            await browser.alarms.clear(constants.PASSWORD_EXPIRY_ALARM);
        }
    });
}

export function createPeriodicAlarm(when?: number) {
    browser.alarms.create(constants.ALARM_NAME, {
        periodInMinutes: constants.CHECK_INTERVAL,
        ...(when !== undefined ? { when } : {}),
    });
}
