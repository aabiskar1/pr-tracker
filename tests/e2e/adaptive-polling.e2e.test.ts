import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { Page, WebWorker } from 'puppeteer';
import { getBrowser, getExtensionId, openExtensionPopup } from './setup.js';
import {
    appData,
    POPULATED_PRS,
    REFRESHED_PRS,
    TEST_PASSWORD,
} from './fixtures.js';
import {
    installGitHubApiMock,
    openSeededPopup,
    readAppData,
    waitForDashboard,
    waitForText,
    type GitHubMock,
} from './harness.js';
import { fireAlarm, waitForSchedule } from './polling.js';

let github: GitHubMock;
let page: Page;
let worker: WebWorker;
const pr = POPULATED_PRS[0]!;
const next = REFRESHED_PRS[0]!;
const at = (minutes: number) =>
    Date.parse('2030-01-01T00:00:00Z') + minutes * 60_000;
const clock = (minutes: number) =>
    worker.evaluate((time) => {
        Date.now = () => time;
    }, at(minutes));

beforeAll(async () => {
    github = await installGitHubApiMock();
    const target = await getBrowser().waitForTarget(
        (item) =>
            item.type() === 'service_worker' &&
            item.url().startsWith(`chrome-extension://${getExtensionId()}/`)
    );
    worker = (await target.worker())!;
});

afterEach(async () => {
    await page.close();
});
afterAll(async () => {
    await github.close();
});

async function quietDashboard(checks: 3 | 6) {
    await clock(0);
    const data = appData([pr]);
    data.preferences!.customQuery = 'is:pr org:acme';
    page = await openSeededPopup(github, { data });
    await waitForSchedule(page, at(0), 0);
    const alarms = await page.evaluate(() => chrome.alarms.getAll());
    expect(
        alarms
            .filter(({ name }) => name === 'check-prs')
            .map((a) => a.periodInMinutes)
    ).toEqual([5]);
    expect(alarms.some(({ name }) => name === 'password-expiry')).toBe(true);
    github.resetRequests();
    const times = [5, 10, 15, 25, 35, 45].slice(0, checks);
    for (const [index, t] of times.entries()) {
        await clock(t);
        await fireAlarm(page);
        await waitForSchedule(page, at(t), Math.min(index + 1, 3));
    }
    expect(github.requests).toHaveLength(checks * 5);
    github.resetRequests();
}

it('checks popup freshness at five minutes and refreshes manually during the quiet tier', async () => {
    await quietDashboard(6);
    await page.close();
    await clock(47);
    page = await openExtensionPopup();
    await waitForDashboard(page);
    expect(github.requests).toHaveLength(0);
    await waitForSchedule(page, at(45), 3);
    await clock(52);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForSchedule(page, at(52), 3);
    await waitForDashboard(page);
    expect(github.requests).toHaveLength(5);
    await clock(53);
    await page.click('[aria-label="Refresh Pull Requests"]');
    await waitForSchedule(page, at(53), 0);
    expect(github.requests).toHaveLength(10);
});

it('discovers a new PR ten minutes after the sixth quiet check and notifies once', async () => {
    await quietDashboard(6);
    const snapshot = await readAppData(page);
    github.setScenario({ pullRequests: [pr, next] });
    await clock(50);
    await fireAlarm(page);
    expect(await readAppData(page)).toEqual(snapshot);
    expect(await page.evaluate(() => chrome.notifications.getAll())).toEqual(
        {}
    );
    expect(github.requests).toHaveLength(0);
    await clock(55);
    await fireAlarm(page);
    await waitForSchedule(page, at(55), 0);
    await waitForText(page, 'li', next.title);
    expect(github.requests).toHaveLength(8);
    const delivered = await page.evaluate(() => chrome.notifications.getAll());
    expect(Object.keys(delivered)).toHaveLength(1);
    await clock(60);
    await fireAlarm(page);
    await waitForSchedule(page, at(60), 1);
    expect(github.requests).toHaveLength(16);
    expect(await page.evaluate(() => chrome.notifications.getAll())).toEqual(
        delivered
    );
    expect((await readAppData(page)).pendingNotificationPullRequestIds).toEqual(
        []
    );
});

it('replaces a quiet search, previews the first result after an empty baseline and refreshes on unlock', async () => {
    await quietDashboard(3);
    await clock(17);
    github.setScenario({ pullRequests: [] });
    const selector = '[aria-label="Custom GitHub search query"]';
    await page.$eval(selector, (el) => (el as HTMLInputElement).select());
    await page.type(selector, 'is:pr org:other');
    await page.click('[aria-label="Save custom search query"]');
    await waitForSchedule(page, at(17), 0);
    await waitForDashboard(page);
    expect((await readAppData(page)).pullRequests).toEqual([]);
    expect(await page.evaluate(() => chrome.notifications.getAll())).toEqual(
        {}
    );

    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    github.setScenario({
        pullRequests: [pr, next],
        beforeResponse(url) {
            if (url.includes(`/fixed-sha-${next.id}/check-runs`)) {
                held.resolve();
                return release.promise;
            }
        },
    });
    await clock(22);
    try {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await held.promise;
        await waitForText(page, 'li', pr.title);
        expect(
            await page.$(`[data-pr-id="${pr.id}"] .pr-card-link`)
        ).not.toBeNull();
        expect((await readAppData(page)).pullRequests).toEqual([]);
    } finally {
        release.resolve();
    }
    await waitForSchedule(page, at(22), 0);
    await waitForDashboard(page);
    expect(
        Object.keys(await page.evaluate(() => chrome.notifications.getAll()))
    ).toHaveLength(1);
    await page.click('[aria-label="Sign Out"]');
    await waitForText(page, 'h2', 'Enter Password');
    expect(await page.evaluate(() => chrome.storage.session.get(null))).toEqual(
        {}
    );
    github.resetRequests();
    await page.type('#currentPassword', TEST_PASSWORD);
    await page.click('[aria-label="Sign In"]');
    await waitForDashboard(page);
    expect(github.requests).toHaveLength(8);
});
