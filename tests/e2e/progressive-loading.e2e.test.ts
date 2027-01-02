import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { Page } from 'puppeteer';
import { appData, progressivePRs, TEST_PASSWORD } from './fixtures.js';
import { openExtensionPopup } from './setup.js';
import {
    installGitHubApiMock,
    openCleanPopup,
    readAppData,
    openSeededPopup,
    resetManualRefreshThrottle,
    seedEncryptedState,
    waitForDashboard,
    waitForText,
    type GitHubMock,
} from './harness.js';

let github: GitHubMock;
let page: Page;
const refresh = '[aria-label="Refresh Pull Requests"]';
const query = 'is:pr org:acme';
const emptyData = () => {
    const data = appData([]);
    data.preferences!.customQuery = query;
    return data;
};

beforeAll(async () => {
    github = await installGitHubApiMock();
});
afterEach(async () => {
    if (page && !page.isClosed()) {
        await page.evaluate(() =>
            chrome.runtime.sendMessage({ type: 'CLEAR_SESSION' })
        );
        await page.close();
    }
    github.resetRequests();
});
afterAll(() => github.close());

function holdRequests(matches: (url: string) => boolean) {
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    return {
        reached: reached.promise,
        release: release.resolve,
        beforeResponse(url: string) {
            if (!matches(url)) return;
            reached.resolve();
            return release.promise;
        },
    };
}

async function start(data = emptyData(), hiddenIds: number[] = []) {
    page = await openCleanPopup();
    await seedEncryptedState(page, { data, hiddenIds });
    await page.reload({ waitUntil: 'domcontentloaded' });
}

const cardIds = () =>
    page.$$eval('[data-pr-id]', (cards) =>
        cards.map((card) => Number(card.getAttribute('data-pr-id')))
    );
const summary = '[data-testid="grouping-summary"]';
const emptyMessage = 'No pull requests found';

it('opens completed cards before the last CI response without publishing a partial snapshot', async () => {
    const prs = progressivePRs(40);
    const data = emptyData();
    const held = holdRequests((url) =>
        url.includes('/fixed-sha-1040/check-runs')
    );
    github.setScenario({
        pullRequests: prs,
        beforeResponse: held.beforeResponse,
        detailEtag: '"v1"',
    });
    page = await openCleanPopup();
    await seedEncryptedState(page, { data });
    const badge = () => page.evaluate(() => chrome.action.getBadgeText({}));
    const before = await badge();
    const notifications = () =>
        page.evaluate(() => chrome.notifications.getAll());
    await page.evaluateOnNewDocument(() => {
        const writes: string[] = [];
        chrome.storage.onChanged.addListener((changes) => {
            if (changes.encryptedAppData) writes.push('snapshot');
            if (changes.encryptedDetailCache) writes.push('cache');
        });
        let revealed = false;
        new MutationObserver(() => {
            const count = document.querySelectorAll('[data-pr-id]').length;
            if (revealed && (!count || document.querySelector('.pr-loading')))
                document.documentElement.dataset.interrupted = 'true';
            if (count) revealed = true;
        }).observe(document, { childList: true, subtree: true });
        Object.assign(window, { writes });
    });
    const writes = () =>
        page.evaluate(
            () => (window as typeof window & { writes: string[] }).writes
        );
    await page.reload({ waitUntil: 'domcontentloaded' });
    try {
        await held.reached;
        const link = await page.waitForSelector(
            '[data-pr-id="1001"] .pr-card-link',
            { visible: true, timeout: 5000 }
        );
        expect(await page.$('[data-pr-id="1040"]')).toBeNull();
        expect(await page.$(refresh)).toBeNull();
        expect(await page.$(cancel)).not.toBeNull();
        expect(await page.$('.pr-loading')).toBeNull();
        expect(await page.$('[data-refresh-stage="load"]')).not.toBeNull();
        expect(
            await page.$eval(
                '[data-testid="last-checked"]',
                (element) => element.textContent
            )
        ).toBe('Not checked yet');
        expect(
            await page.$('[data-pr-id="1001"] [data-review-status="approved"]')
        ).not.toBeNull();
        expect(
            await page.$('[data-pr-id="1001"] [data-ci-status="passing"]')
        ).not.toBeNull();
        expect(await readAppData(page)).toEqual(data);
        expect(await badge()).toBe(before);
        expect(await notifications()).toEqual({});
        expect(await writes()).toEqual([]);

        // Exercise keyboard activation without navigating to a live GitHub page.
        await link!.evaluate((anchor) => {
            anchor.addEventListener(
                'click',
                (event) => {
                    event.preventDefault();
                    anchor.setAttribute('data-activated', 'true');
                },
                { once: true }
            );
        });
        await link!.focus();
        await page.keyboard.press('Enter');
        expect(
            await link!.evaluate((anchor) => [
                anchor.getAttribute('data-activated'),
                anchor.getAttribute('href'),
                anchor.getAttribute('target'),
            ])
        ).toEqual(['true', prs[0].html_url, '_blank']);
    } finally {
        held.release();
    }

    await waitForDashboard(page);
    const expected = prs.map((pr) => pr.id);
    expect(await cardIds()).toEqual(expected);
    expect(await page.$('[data-activated="true"]:focus')).not.toBeNull();
    const committed = await readAppData(page);
    expect(committed.pullRequests.map((pr) => pr.id)).toEqual(expected);
    expect(committed.oldPullRequests).toEqual(committed.pullRequests);
    expect(committed.pendingNotificationPullRequestIds).toEqual([]);
    expect(committed.lastSuccessfulRefreshAt).toBeTruthy();
    expect(
        await page.$eval(
            '[data-testid="last-checked"]',
            (element) => element.textContent
        )
    ).toBe('Checked just now');
    expect(await writes()).toEqual(['snapshot', 'cache']);
    expect(await page.$('html[data-interrupted]')).toBeNull();
    expect(await badge()).toBe('40');
    expect(await notifications()).toEqual({});
    expect(github.requests).toHaveLength(122);
});

it('replays completed cards on reopening without a second fetch or waiting for the first PR', async () => {
    const held = holdRequests((url) =>
        url.includes('/fixed-sha-1001/check-runs')
    );
    github.setScenario({
        pullRequests: progressivePRs(8),
        beforeResponse: held.beforeResponse,
    });
    await start();
    try {
        await held.reached;
        await waitForText(page, summary, '7 PRs so far');
        expect(await cardIds()).toEqual([
            1002, 1003, 1004, 1005, 1006, 1007, 1008,
        ]);
        expect(await page.$('.pr-card-arriving')).toBeNull();
        await page.close();
        page = await openExtensionPopup();
        await waitForText(page, summary, '7 PRs so far');
        expect(await page.$(refresh)).toBeNull();
        expect(await page.$(cancel)).not.toBeNull();
        expect(await readAppData(page)).toEqual(emptyData());
        expect(github.requests).toHaveLength(26);
    } finally {
        held.release();
    }
    await waitForDashboard(page);
    expect(await cardIds()).toEqual(progressivePRs(8).map((pr) => pr.id));
    expect(github.requests).toHaveLength(26);
});

it('removes temporary cards on required failure and recovers on manual refresh', async () => {
    const held = holdRequests((url) => url.endsWith('/pulls/1008'));
    const prs = progressivePRs(8);
    github.setScenario({
        pullRequests: prs,
        beforeResponse: held.beforeResponse,
        detailStatusByPrId: { 1008: 503 },
    });
    await start();
    try {
        await held.reached;
        await page.waitForSelector('.pr-card-link', { visible: true });
        expect(await readAppData(page)).toEqual(emptyData());
    } finally {
        held.release();
    }
    await waitForDashboard(page);
    await waitForText(page, '[role="alert"]', '503');
    expect(await cardIds()).toEqual([]);
    expect(await page.evaluate(() => document.body.textContent)).not.toContain(
        emptyMessage
    );
    expect(await readAppData(page)).toEqual(emptyData());
    github.setScenario({ pullRequests: prs });
    await page.click(refresh);
    await page.waitForSelector('[data-pr-id="1008"]');
    await waitForDashboard(page);
    expect(await cardIds()).toEqual(prs.map((pr) => pr.id));
    expect(await page.$('[role="alert"]')).toBeNull();
});

it('retires stale previews as soon as another popup selects a different query', async () => {
    const a = holdRequests((url) => url.includes('/fixed-sha-1004/check-runs'));
    const b = holdRequests((url) => url.includes('/fixed-sha-1008/check-runs'));
    // Supersession aborts A immediately. Hold B's lookup so no legitimate
    // replacement card can race the assertion that A's preview disappeared.
    const lookup = holdRequests((url) => url.endsWith('/user'));
    const prs = progressivePRs(8);
    const replacement = 'is:pr repo:acme/replacement';
    github.setScenario({
        pullRequests: prs.slice(0, 4),
        beforeResponse: a.beforeResponse,
    });
    await start();
    try {
        await a.reached;
        await waitForText(page, summary, '3 PRs so far');
        github.setScenario({
            pullRequests: prs.slice(4),
            beforeResponse: (url) =>
                lookup.beforeResponse(url) ?? b.beforeResponse(url),
        });
        await page.evaluate((customQuery) => {
            void chrome.runtime.sendMessage({
                type: 'CHECK_PRS',
                manual: true,
                customQuery,
            });
        }, replacement);
        await page.waitForSelector('.pr-loading');
        await expect
            .poll(
                async () => (await readAppData(page)).preferences?.customQuery
            )
            .toBe(replacement);
        expect(await cardIds()).toEqual([]);
        a.release();
        lookup.release();
        await b.reached;
        await waitForText(page, summary, '3 PRs so far');
        expect(await cardIds()).toEqual([1005, 1006, 1007]);
        const interim = await readAppData(page);
        expect(interim.pullRequests).toEqual([]);
        expect(interim.snapshotQuery).toBe(query);
        expect(interim.oldPullRequests).toEqual([]);
        expect(interim.lastSuccessfulRefreshAt).toBeUndefined();
    } finally {
        a.release();
        lookup.release();
        b.release();
    }
    await waitForDashboard(page);
    expect(await cardIds()).toEqual([1005, 1006, 1007, 1008]);
    const data = await readAppData(page);
    expect(data.snapshotQuery).toBeUndefined();
    expect(data.pendingNotificationPullRequestIds).toEqual([]);
    expect(data.oldPullRequests).toEqual(data.pullRequests);
    expect(await page.evaluate(() => chrome.notifications.getAll())).toEqual(
        {}
    );
});

it('drops a live preview on sign-out and ignores late responses', async () => {
    const held = holdRequests((url) =>
        url.includes('/fixed-sha-1004/check-runs')
    );
    github.setScenario({
        pullRequests: progressivePRs(4),
        beforeResponse: held.beforeResponse,
    });
    await start();
    try {
        await held.reached;
        await waitForText(page, summary, '3 PRs so far');
        await page.click('[aria-label="Sign Out"]');
        await waitForText(page, 'h2', 'Enter Password');
    } finally {
        held.release();
    }
    expect(await cardIds()).toEqual([]);
    expect(await readAppData(page)).toEqual(emptyData());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForText(page, 'h2', 'Enter Password');
    expect(await cardIds()).toEqual([]);
});

it('hydrates hidden IDs and filters before showing any cards and keeps view changes during loading', async () => {
    const prs = progressivePRs(6);
    prs[1].draft = true;
    const data = emptyData();
    data.preferences!.filters!.showDrafts = false;
    data.preferences!.grouping = {
        mode: 'none',
        collapsedRepositories: ['acme/service-2'],
    };
    // Only hidden #1001 can finish until the user has changed their view.
    const visible = holdRequests(
        (url) =>
            url.includes('/check-runs') && !url.includes('/fixed-sha-1001/')
    );
    const last = holdRequests((url) =>
        url.includes('/fixed-sha-1006/check-runs')
    );
    github.setScenario({
        pullRequests: prs,
        beforeResponse: (url) =>
            last.beforeResponse(url) ?? visible.beforeResponse(url),
    });
    page = await openCleanPopup();
    await seedEncryptedState(page, { data, hiddenIds: [1001] });
    await page.evaluateOnNewDocument(() => {
        new MutationObserver(() => {
            if (
                document.querySelector(
                    '[data-pr-id="1001"],[data-pr-id="1002"]'
                )
            )
                document.documentElement.dataset.exposed = 'true';
        }).observe(document, { subtree: true, childList: true });
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    try {
        await visible.reached;
        await expect
            .poll(() =>
                github.requests.some((url) => url.endsWith('/pulls/1005'))
            )
            .toBe(true);
        await waitForText(page, summary, 'Loading');
        expect(await page.$('.pr-loading')).not.toBeNull();
        expect(
            await page.evaluate(() => document.body.textContent)
        ).not.toContain(emptyMessage);
        await page.select('[aria-label="Sort pull requests"]', 'oldest');
        visible.release();
        await last.reached;
        await waitForText(page, summary, '3 PRs so far');
        expect(await cardIds()).toEqual([1005, 1004, 1003]);
        expect(await page.$('html[data-exposed]')).toBeNull();
        await page.select('[name="pr-grouping"]', 'repository');
        await page.waitForSelector(
            '[data-repository-group="acme/service-2"] button[aria-expanded="false"]'
        );
        expect(await cardIds()).toEqual([1004, 1005]);
        const search = '[aria-label="Search Pull Requests"]';
        await page.type(search, '1003');
        await page.waitForSelector('[data-pr-id="1003"]');
        expect(await cardIds()).toEqual([1003]);
        await page.type(search, '0');
        await page.waitForSelector('.pr-loading');
        expect(
            await page.evaluate(() => document.body.textContent)
        ).not.toContain(emptyMessage);
        await page.focus(search);
        await page.keyboard.down('Control');
        await page.keyboard.press('A');
        await page.keyboard.up('Control');
        await page.keyboard.press('Backspace');
        await page.waitForSelector('[data-pr-id="1005"]');
        await page.click('[data-pr-id="1005"] [aria-label="Hide PR"]');
        await page.waitForSelector('[data-pr-id="1005"]', { hidden: true });
        await page.click('[aria-label="Show Hidden"]');
        await page.waitForSelector(
            '[data-pr-id="1001"] [aria-label="Unhide PR"]'
        );
        await page.click('[data-pr-id="1001"] [aria-label="Unhide PR"]');
        await page.waitForSelector(
            '[data-pr-id="1001"] [aria-label="Hide PR"]:not([aria-disabled])'
        );
        await page.click('[aria-label="Show Hidden"]');
        await expect
            .poll(
                async () =>
                    (await readAppData(page)).preferences?.filters?.showHidden
            )
            .toBe(false);
        expect(await cardIds()).toEqual([1001, 1004]);
        const stored = await readAppData(page);
        expect(stored.pullRequests).toEqual([]);
        expect(stored.oldPullRequests).toEqual([]);
        expect(stored.lastSuccessfulRefreshAt).toBeUndefined();
        expect(stored.preferences?.sort).toBe('oldest');
        expect(stored.preferences?.grouping?.mode).toBe('repository');
    } finally {
        visible.release();
        last.release();
    }
    await waitForDashboard(page);
    expect(await cardIds()).toEqual([1001, 1004, 1006]);
    expect((await readAppData(page)).pullRequests).toHaveLength(6);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForDashboard(page);
    expect(await cardIds()).toEqual([1001, 1004, 1006]);
});

it('keeps cached cards and the previous-query label even when a local filter matches only incoming cards', async () => {
    const held = holdRequests((url) =>
        url.includes('/fixed-sha-1008/check-runs')
    );
    const data = appData();
    data.snapshotQuery = null;
    data.preferences!.customQuery = query;
    github.setScenario({
        pullRequests: progressivePRs(8),
        beforeResponse: held.beforeResponse,
    });
    await start(data);
    try {
        await held.reached;
        await waitForText(
            page,
            '[role="status"]',
            'Results from previous query'
        );
        await page.waitForSelector('.popup-header:not([inert])');
        expect(await cardIds()).toEqual([101, 104, 103, 102]);
        expect(await page.$('.pr-refresh-sweep')).not.toBeNull();
        await page.type('[aria-label="Search Pull Requests"]', 'Fixture');
        await waitForText(page, 'p', emptyMessage);
        expect(await page.$('.pr-loading')).toBeNull();
        expect(await cardIds()).toEqual([]);
        expect(await readAppData(page)).toEqual(data);
    } finally {
        held.release();
    }
    await waitForDashboard(page);
    await waitForText(page, summary, '8 PRs');
    expect(await cardIds()).toEqual(progressivePRs(8).map((pr) => pr.id));
    expect(await page.evaluate(() => document.body.textContent)).not.toContain(
        'Results from previous query'
    );
});

it('keeps skeletons for a search with no matches until it commits', async () => {
    const held = holdRequests((url) => url.includes('/search/issues'));
    github.setScenario({
        pullRequests: [],
        beforeResponse: held.beforeResponse,
    });
    await start();
    try {
        await held.reached;
        await waitForText(page, summary, 'Loading');
        expect(await page.$('.pr-loading')).not.toBeNull();
        expect(
            await page.evaluate(() => document.body.textContent)
        ).not.toContain(emptyMessage);
    } finally {
        held.release();
    }
    await waitForDashboard(page);
    await waitForText(page, 'p', emptyMessage);
    expect((await readAppData(page)).lastSuccessfulRefreshAt).toBeTruthy();
});

it('waits for a complete card and only notifies after committing over an empty baseline', async () => {
    github.setScenario({ pullRequests: [] });
    await start();
    await waitForDashboard(page);
    const baseline = await readAppData(page);
    expect(baseline.lastSuccessfulRefreshAt).toBeDefined();
    const firstFour = holdRequests((url) =>
        /fixed-sha-100[1-4]\/check-runs/.test(url)
    );
    const last = holdRequests((url) =>
        url.includes('/fixed-sha-1008/check-runs')
    );
    github.resetRequests();
    github.setScenario({
        pullRequests: progressivePRs(8),
        beforeResponse: (url) =>
            firstFour.beforeResponse(url) ?? last.beforeResponse(url),
    });
    await page.click(refresh);
    try {
        await expect
            .poll(
                () =>
                    github.requests.filter((url) => url.includes('/check-runs'))
                        .length
            )
            .toBe(4);
        expect(await page.$('.pr-loading')).not.toBeNull();
        expect(await cardIds()).toEqual([]);
        expect(
            await page.evaluate(() => document.body.textContent)
        ).not.toContain(emptyMessage);
        expect(github.requests).toHaveLength(14);
        firstFour.release();
        await last.reached;
        await waitForText(page, summary, '7 PRs so far');
        expect(await readAppData(page)).toEqual(baseline);
        expect(
            await page.evaluate(() => chrome.notifications.getAll())
        ).toEqual({});
    } finally {
        firstFour.release();
        last.release();
    }
    await waitForDashboard(page);
    expect(await cardIds()).toEqual(progressivePRs(8).map((pr) => pr.id));
    expect(
        Object.keys(await page.evaluate(() => chrome.notifications.getAll()))
    ).toHaveLength(1);
    const committed = await readAppData(page);
    expect(committed.oldPullRequests).toEqual(committed.pullRequests);
    expect(committed.pendingNotificationPullRequestIds).toEqual([]);
    expect(github.requests).toHaveLength(26);
});

it('cannot subscribe an old popup to another session when hydration finishes after Full Reset', async () => {
    const original = holdRequests((url) => url.endsWith('/user'));
    github.setScenario({
        pullRequests: [],
        beforeResponse: original.beforeResponse,
    });
    page = await openCleanPopup();
    await seedEncryptedState(page, { data: emptyData() });
    await page.evaluateOnNewDocument(() => {
        const get = chrome.storage.local.get.bind(chrome.storage.local);
        Object.defineProperty(chrome.storage.local, 'get', {
            value: async (keys: string | string[]) => {
                const result = await get(keys);
                if (
                    Array.isArray(keys) &&
                    keys.includes('encryptedHiddenPrIds') &&
                    !document.documentElement.dataset.held
                ) {
                    document.documentElement.dataset.held = 'true';
                    await new Promise<void>((resolve) =>
                        window.addEventListener(
                            'release-hidden',
                            () => resolve(),
                            { once: true }
                        )
                    );
                }
                return result;
            },
        });
        new MutationObserver(() => {
            if (document.querySelector('.pr-card-link'))
                document.documentElement.dataset.exposed = 'true';
        }).observe(document, { childList: true, subtree: true });
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    const replacement = holdRequests((url) =>
        url.includes('/fixed-sha-1004/check-runs')
    );
    let fresh: Page | undefined;
    try {
        await original.reached;
        await page.waitForSelector('html[data-held]');
        await page.evaluate(() =>
            chrome.runtime.sendMessage({ type: 'RESET_ACCOUNT' })
        );
        original.release();
        github.setScenario({
            pullRequests: progressivePRs(4),
            beforeResponse: replacement.beforeResponse,
        });
        await seedEncryptedState(page, {
            data: emptyData(),
            password: 'different-fixture-password',
        });
        await page.evaluate(() =>
            window.dispatchEvent(new Event('release-hidden'))
        );
        await page.waitForSelector('.popup-header:not([inert])');
        fresh = await openExtensionPopup();
        await replacement.reached;
        await waitForText(fresh, summary, '3 PRs so far');
        expect(await page.$('html[data-exposed]')).toBeNull();
        replacement.release();
        await waitForDashboard(fresh);
        expect(await page.$('html[data-exposed]')).toBeNull();
    } finally {
        original.release();
        replacement.release();
        await fresh?.close();
    }
});

it('previews a default dashboard after password entry with no saved app data', async () => {
    const held = holdRequests((url) =>
        url.includes('/fixed-sha-1004/check-runs')
    );
    github.setScenario({
        pullRequests: progressivePRs(4),
        beforeResponse: held.beforeResponse,
    });
    page = await openCleanPopup();
    await seedEncryptedState(page, { remember: false });
    await page.evaluate(() =>
        chrome.storage.local.remove(['encryptedAppData', 'appDataIv'])
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForText(page, 'h2', 'Enter Password');
    await page.type('#currentPassword', TEST_PASSWORD);
    await page.click('[aria-label="Sign In"]');
    try {
        await held.reached;
        await waitForText(page, summary, '3 PRs so far');
        expect(await cardIds()).toEqual([1001, 1002, 1003]);
        expect(
            await page.evaluate(() =>
                chrome.storage.local.get('encryptedAppData')
            )
        ).toEqual({});
    } finally {
        held.release();
    }
    await waitForDashboard(page);
    expect(await cardIds()).toEqual([1001, 1002, 1003, 1004]);
    expect((await readAppData(page)).pullRequests).toHaveLength(4);
    expect(github.requests).toHaveLength(16);
});

const cancel = '.popup-header [aria-label="Cancel refresh"]';
const resume = '[aria-label="Resume search"]';
const reset = '[aria-label="Reset to default search"]';
const proceed = '[aria-label="Continue large search"]';
const broad = 'is:pr abcd';

async function saveQuery(text: string) {
    await page.focus('.custom-query-input');
    await page.$eval('.custom-query-input', (field) =>
        (field as HTMLInputElement).select()
    );
    await page.type('.custom-query-input', text);
    await page.keyboard.press('Enter');
}

it('declines a large replacement before page two, preserves the cache and only alerts for a later new match', async () => {
    const original = progressivePRs(1);
    page = await openSeededPopup(github, { data: appData(original) });
    const notifications = () =>
        page.evaluate(() => chrome.notifications.getAll());
    const before = await readAppData(page);
    github.resetRequests();
    github.setScenario({ pullRequests: progressivePRs(250) });
    await saveQuery(broad);
    await page.waitForSelector(proceed);
    await waitForText(page, '[role="status"]', 'GitHub found 250 results');
    expect(github.requests).toHaveLength(2);
    await page.close();
    page = await openExtensionPopup();
    await page.waitForSelector(proceed);
    expect(await page.$(cancel)).toBeNull();
    expect(await page.$(refresh + ':disabled')).not.toBeNull();
    await page.click(
        '.filter-bar-container [aria-label="Cancel large search"]'
    );
    await page.waitForSelector(resume);
    const status = '.filter-bar-container [role="status"]';
    await waitForText(page, status, 'Search paused.');
    expect(await page.$(status + ' svg[aria-hidden="true"]')).not.toBeNull();
    expect(github.requests).toHaveLength(2);
    expect(await cardIds()).toEqual([1001]);
    const paused = await readAppData(page);
    expect(paused.pullRequests).toEqual(before.pullRequests);
    expect(paused.oldPullRequests).toEqual(before.oldPullRequests);
    expect(paused.lastSuccessfulRefreshAt).toBe(before.lastSuccessfulRefreshAt);
    expect(paused.snapshotQuery).toBeNull();
    expect(await notifications()).toEqual({});
    const replacement = progressivePRs(3).slice(1);
    github.setScenario({ pullRequests: replacement.slice(0, 1) });
    await saveQuery('is:pr repo:acme/new');
    await page.waitForSelector('[data-pr-id="1002"]');
    await waitForDashboard(page);
    expect(await notifications()).toEqual({});
    github.setScenario({ pullRequests: replacement });
    await resetManualRefreshThrottle();
    await page.click(refresh);
    await page.waitForSelector('[data-pr-id="1003"]');
    await waitForDashboard(page);
    expect(Object.keys(await notifications())).toHaveLength(1);
    expect((await readAppData(page)).pendingNotificationPullRequestIds).toEqual(
        []
    );
});

it('continues from the first page and publishes the entire confirmed list only on success', async () => {
    const prs = progressivePRs(101);
    const held = holdRequests((url) =>
        url.includes('/fixed-sha-1101/check-runs')
    );
    github.setScenario({
        pullRequests: prs,
        beforeResponse: held.beforeResponse,
    });
    await start();
    try {
        await page.waitForSelector(proceed);
        expect(github.requests).toHaveLength(2);
        await page.focus(proceed);
        await page.keyboard.press('Enter');
        await held.reached;
        await waitForText(page, '[data-refresh-stage="load"]', '100 of 101');
        expect(await cardIds()).toHaveLength(100);
        expect((await readAppData(page)).pullRequests).toEqual([]);
    } finally {
        held.release();
    }
    await waitForDashboard(page);
    await page.waitForSelector('[data-pr-id="1101"]');
    expect((await readAppData(page)).pullRequests.map((pr) => pr.id)).toEqual(
        prs.map((pr) => pr.id)
    );
    expect(github.requests).toHaveLength(306);
    expect(await page.$(cancel)).toBeNull();
});

it.each(['discovery', 'enrichment', 'reset'])(
    'recovers during %s, including across popup reopening',
    async (stage) => {
        const held = holdRequests((url) =>
            stage === 'discovery'
                ? url.includes('/search/issues')
                : /\/pulls\/\d+$/.test(url) &&
                  Number(url.split('/').at(-1)) > 1005
        );
        const data = emptyData();
        data.preferences!.customQuery = broad;
        github.setScenario({
            pullRequests: progressivePRs(250),
            beforeResponse: held.beforeResponse,
        });
        await start(data);
        try {
            if (stage !== 'discovery') {
                await page.waitForSelector(proceed);
                await page.click(proceed);
            }
            await held.reached;
            await page.waitForSelector(cancel);
            if (stage !== 'discovery') {
                await waitForText(
                    page,
                    '[data-refresh-stage="load"]',
                    '5 of 250'
                );
                await page.close();
                page = await openExtensionPopup();
                await waitForText(
                    page,
                    '[data-refresh-stage="load"]',
                    '5 of 250'
                );
                expect(await cardIds()).toHaveLength(5);
                expect(await page.$(cancel + ':enabled')).not.toBeNull();
                expect(await page.$(refresh)).toBeNull();
            }
            const dispatched = github.requests.length;
            if (stage === 'reset') {
                github.setScenario({ pullRequests: progressivePRs(1) });
                await page.click(reset);
                await waitForDashboard(page);
                await page.waitForFunction(
                    () => document.querySelectorAll('[data-pr-id]').length === 1
                );
                const saved = await readAppData(page);
                expect(saved.preferences?.customQuery).toBeUndefined();
                expect(saved.pullRequests).toHaveLength(1);
                expect(saved.snapshotQuery).toBeUndefined();
                return;
            }
            const elapsed = await page.evaluate(async (selector) => {
                const start = performance.now();
                document.querySelector<HTMLButtonElement>(selector)!.click();
                while (
                    document.querySelector(selector) ||
                    !document.querySelector(
                        '[aria-label="Resume search"]:enabled'
                    )
                )
                    await new Promise(requestAnimationFrame);
                return Math.round(performance.now() - start);
            }, cancel);
            expect(await cardIds()).toEqual([]);
            expect(await page.$('[role="alert"]')).toBeNull();
            held.release();
            await page.close();
            page = await openExtensionPopup();
            await page.waitForSelector(resume);
            expect(await page.$(cancel)).toBeNull();
            expect(await page.$(refresh + ':disabled')).not.toBeNull();
            const paused = await readAppData(page);
            expect(paused.preferences?.customQuery).toBe(broad);
            expect(paused.pullRequests).toEqual([]);
            expect(paused.lastSuccessfulRefreshAt).toBeUndefined();
            expect(github.requests).toHaveLength(dispatched);
            console.info('CANCEL_MEASUREMENT', {
                stage,
                elapsed,
                dispatched,
                after: github.requests.length - dispatched,
            });
        } finally {
            held.release();
        }
    }
);

it('allows Reset in a saved broad search warning beyond the GitHub ceiling', async () => {
    const data = emptyData();
    data.preferences!.customQuery = broad;
    github.setScenario({ pullRequests: progressivePRs(1001) });
    await start(data);
    await page.waitForSelector(proceed);
    await waitForText(
        page,
        '[role="status"]',
        'Only the first 1,000 are available'
    );
    expect(github.requests).toHaveLength(2);
    github.setScenario({ pullRequests: progressivePRs(1) });
    await page.click(reset);
    await page.waitForSelector('[data-pr-id="1001"]');
    await waitForDashboard(page);
    expect((await readAppData(page)).preferences?.searchHold).toBeUndefined();
    expect(github.requests).toHaveLength(9);
});
