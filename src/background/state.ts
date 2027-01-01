import { POLL_MINUTES, POLL_MS, type PollingSchedule } from './pollingPolicy';

// Shared state for the background script
export const state = {
    sessionPassword: null as string | null,
    rememberPassword: false,
    sessionGeneration: 0,
    sessionLocked: false,
    lastRefreshTime: 0,
    polling: undefined as PollingSchedule | undefined,
    isCheckingPRs: false,
    lastNewPRNotificationTime: 0,
};

export const constants = {
    ALARM_NAME: 'check-prs',
    CHECK_INTERVAL: POLL_MINUTES,
    PASSWORD_EXPIRY_ALARM: 'password-expiry',
    REFRESH_INTERVAL: POLL_MS,
    NOTIFICATION_THROTTLE_MS: 30000, // 30 seconds
    NOTIFICATION_ICON: 'icons/icon-128.png',
};
