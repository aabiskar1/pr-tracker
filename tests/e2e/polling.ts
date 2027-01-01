import type { PollingSchedule } from '../../src/background/pollingPolicy';
import type { Page } from 'puppeteer';

// Only the background clock is virtual. Ask each browser to deliver the named
// alarm immediately and use the recorded session checkpoint as a commit barrier.
export async function fireAlarm(page: Page) {
    await page.evaluate(() => {
        const api =
            (globalThis as typeof globalThis & { browser?: typeof chrome })
                .browser ?? chrome;
        return new Promise<void>((resolve) => {
            const listener = (alarm: chrome.alarms.Alarm) => {
                if (alarm.name !== 'check-prs') return;
                api.alarms.onAlarm.removeListener(listener);
                resolve();
            };
            api.alarms.onAlarm.addListener(listener);
            api.alarms.create('check-prs', {
                when: Date.now(),
                periodInMinutes: 5,
            });
        });
    });
}

export async function waitForSchedule(page: Page, time: number, quiet: number) {
    await page.waitForFunction(
        async (expected, count) => {
            const api =
                (globalThis as typeof globalThis & { browser?: typeof chrome })
                    .browser ?? chrome;
            const { prTrackerPolling } = (await api.storage.session.get(
                'prTrackerPolling'
            )) as { prTrackerPolling?: PollingSchedule };
            return (
                prTrackerPolling?.checkedAt === expected &&
                prTrackerPolling?.quiet === count
            );
        },
        { timeout: 5000 },
        time,
        quiet
    );
}
