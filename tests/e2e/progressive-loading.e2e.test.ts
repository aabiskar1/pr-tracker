import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { Page } from 'puppeteer';
import { appData, progressivePRs, TEST_PASSWORD } from './fixtures.js';
import { openExtensionPopup } from './setup.js';
import {
    installGitHubApiMock,
    openCleanPopup,
    readAppData,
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
        expect(await page.$(`${refresh}[aria-busy="true"]`)).not.toBeNull();
        expect(await page.$('.pr-loading')).toBeNull();
        expect(await page.$('.refresh-in-progress')).not.toBeNull();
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
        expect(await page.$(`${refresh}[aria-busy="true"]`)).not.toBeNull();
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
            beforeResponse: b.beforeResponse,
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
