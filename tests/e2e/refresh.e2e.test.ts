import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Page } from 'puppeteer';
import {
    installGitHubApiMock,
    openCleanPopup,
    openSeededPopup,
    readAppData,
    resetManualRefreshThrottle,
    seedEncryptedState,
    waitForDashboard,
    waitForText,
    writeAppData,
    type GitHubMock,
} from './harness.js';
import { appData, POPULATED_PRS, REFRESHED_PRS } from './fixtures.js';

const refreshButton = '[aria-label="Refresh Pull Requests"]';
const saveQuery = '[aria-label="Save custom search query"]';
const resetQuery = '[aria-label="Reset to default search"]';
const queryInput = '[aria-label="Custom GitHub search query"]';
const searchInput = '[aria-label="Search Pull Requests"]';
const refreshSweep = '.pr-refresh-sweep';
const emptyMessage = 'No pull requests found';
const savedQuery = 'is:open is:pr org:acme';
const nextQuery = 'is:open is:pr org:octo';
const dataWithQuery = () => {
    const data = appData(POPULATED_PRS);
    return {
        ...data,
        preferences: { ...data.preferences, customQuery: savedQuery },
    };
};

async function setQueryInput(page: Page, value: string) {
    await page.focus(queryInput);
    await page.$eval(queryInput, (input) =>
        (input as HTMLInputElement).select()
    );
    await page.type(queryInput, value);
}

describe('manual refresh journey', () => {
    let github: GitHubMock;
    const pages: Page[] = [];

    beforeAll(async () => {
        github = await installGitHubApiMock();
    });

    afterEach(async () => {
        for (const page of pages.splice(0)) {
            if (page.isClosed()) continue;
            // A fresh popup would otherwise auto-refresh the previous scenario.
            expect(
                await page.evaluate(() =>
                    chrome.runtime.sendMessage({ type: 'CLEAR_SESSION' })
                )
            ).toBe(true);
            await page.close();
        }
    });

    afterAll(async () => {
        await Promise.all(pages.map((page) => page.close()));
        await github.close();
    });

    it('uses popup-to-background messaging and persists the deterministic update', async () => {
        const page = await openSeededPopup(github, {
            data: appData([POPULATED_PRS[0]]),
        });
        pages.push(page);
        await waitForText(page, 'li', POPULATED_PRS[0].title);
        await page.emulateMediaFeatures([
            { name: 'prefers-reduced-motion', value: 'no-preference' },
        ]);
        github.setScenario({ pullRequests: REFRESHED_PRS });
        github.resetRequests();
        const pause = github.pauseNextUserRequest();
        try {
            await page.click(refreshButton);
            await pause.reached;
            await page.waitForSelector(`${refreshButton}[aria-busy="true"]`);
            expect(await page.$(`${refreshButton}:disabled`)).not.toBeNull();
            expect(await page.$('.pr-loading')).toBeNull();
            await waitForText(page, 'li', POPULATED_PRS[0].title);
            expect(await page.$('.refresh-in-progress')).not.toBeNull();
            expect(
                await page.$$eval(refreshSweep, (sweeps) =>
                    sweeps.map((sweep) => ({
                        animation: getComputedStyle(sweep, '::before')
                            .animationName,
                        pointerEvents: getComputedStyle(sweep).pointerEvents,
                    }))
                )
            ).toEqual([
                { animation: 'pr-refresh-shimmer', pointerEvents: 'none' },
            ]);

            // A search can still be used during refresh. Its empty result is
            // distinct from an empty collection and should never show skeletons.
            await page.type(searchInput, 'no matching pull requests');
            await waitForText(page, 'p', emptyMessage);
            expect(await page.$('.pr-loading')).toBeNull();
            expect(await page.$(refreshSweep)).toBeNull();

            await page.$eval(searchInput, (input) =>
                (input as HTMLInputElement).select()
            );
            await page.keyboard.press('Backspace');
            await waitForText(page, 'li', POPULATED_PRS[0].title);
            await page.waitForSelector(refreshSweep);
            await page.emulateMediaFeatures([
                { name: 'prefers-reduced-motion', value: 'reduce' },
            ]);
            expect(
                await page.$eval(
                    refreshSweep,
                    (sweep) => getComputedStyle(sweep, '::before').animationName
                )
            ).toBe('none');
            expect(
                await page.$eval(
                    '.refresh-in-progress',
                    (icon) => getComputedStyle(icon).animationName
                )
            ).toBe('none');
        } finally {
            pause.release();
        }
        await waitForText(page, 'li', 'Deterministic refresh result');
        await waitForDashboard(page);
        expect(await page.$(refreshSweep)).toBeNull();
        expect(await page.$('.refresh-in-progress')).toBeNull();

        expect(github.requests).toContain('https://api.github.com/user');
        expect(
            github.requests.some((url) => url.includes('/search/issues'))
        ).toBe(true);
        const stored = await readAppData(page);
        expect(stored.lastSuccessfulRefreshAt).toBe(stored.lastUpdated);
        await waitForText(
            page,
            '[data-testid="last-checked"]',
            'Checked just now'
        );
        expect(stored.pullRequests.map((pr) => pr.title)).toEqual([
            'Deterministic refresh result',
        ]);
    });

    it('locks conflicting controls during startup without blocking cached PRs or local controls', async () => {
        const page = await openCleanPopup();
        pages.push(page);
        github.setScenario({ pullRequests: POPULATED_PRS });
        await seedEncryptedState(page, { data: dataWithQuery() });
        const pause = github.pauseNextUserRequest();
        try {
            await page.reload({ waitUntil: 'domcontentloaded' });
            await pause.reached;
            await waitForText(page, 'li', POPULATED_PRS[0].title);
            await setQueryInput(page, nextQuery);
            for (const control of [refreshButton, saveQuery, resetQuery])
                expect(await page.$(`${control}:disabled`)).not.toBeNull();

            // Search, filters and sort still operate on the cached cards.
            await page.type(searchInput, 'authentication flow');
            await page.waitForFunction(
                () => document.querySelectorAll('.pr-card-link').length === 1
            );
            expect(
                await page.select('[aria-label="Sort pull requests"]', 'oldest')
            ).toEqual(['oldest']);
            await page.click('[aria-label="Show Ready"]');
            await waitForText(page, 'p', emptyMessage);
            await page.click('[aria-label="Show Ready"]');
            await waitForText(page, 'li', POPULATED_PRS[0].title);
            expect((await readAppData(page)).preferences?.customQuery).toBe(
                savedQuery
            );
        } finally {
            pause.release();
        }
        await waitForDashboard(page);
        await setQueryInput(page, nextQuery);
        for (const control of [refreshButton, saveQuery, resetQuery])
            expect(await page.$(`${control}:enabled`)).not.toBeNull();
    });

    it('blocks conflicting controls during query save and reset, and releases them after an API failure', async () => {
        const page = await openSeededPopup(github, { data: dataWithQuery() });
        pages.push(page);
        github.setScenario({ pullRequests: POPULATED_PRS, searchStatus: 503 });
        await setQueryInput(page, nextQuery);
        const save = github.pauseNextUserRequest();
        try {
            await page.click(saveQuery);
            await save.reached;
            await page.waitForSelector(
                `${refreshButton}:disabled[aria-busy="true"]`
            );
            await setQueryInput(page, 'is:open is:pr org:another');
            expect(await page.$(`${saveQuery}:disabled`)).not.toBeNull();
            expect(await page.$(`${resetQuery}:disabled`)).not.toBeNull();
            expect((await readAppData(page)).preferences?.customQuery).toBe(
                nextQuery
            );
            await waitForText(page, 'li', POPULATED_PRS[0].title);
        } finally {
            save.release();
        }
        await waitForText(page, '[role="alert"]', '503');
        await waitForDashboard(page);
        expect(await page.$(`${resetQuery}:enabled`)).not.toBeNull();

        await waitForText(
            page,
            '[role="status"]',
            'Results from previous query'
        );
        expect(await page.$('[data-testid="last-checked"]')).toBeNull();
        github.setScenario({ pullRequests: POPULATED_PRS });
        const reset = github.pauseNextUserRequest();
        try {
            await page.click(resetQuery);
            await reset.reached;
            await page.waitForSelector(
                `${refreshButton}:disabled[aria-busy="true"]`
            );
            await setQueryInput(page, savedQuery);
            expect(await page.$(`${saveQuery}:disabled`)).not.toBeNull();
            expect(
                (await readAppData(page)).preferences?.customQuery
            ).toBeUndefined();
        } finally {
            reset.release();
        }
        await waitForDashboard(page);
        expect(await page.$(`${refreshButton}:enabled`)).not.toBeNull();
        expect(await page.$(`${saveQuery}:enabled`)).not.toBeNull();
    });

    it('silently switches between merged PR searches and notifies a later discovery', async () => {
        const a = {
            ...POPULATED_PRS[0],
            state: 'closed',
            title: 'Prepare release 1.0.25',
        };
        const b = {
            ...POPULATED_PRS[2],
            state: 'closed',
            title: 'Preserve filter contrast',
        };
        const query = (title: string) =>
            `repo:aabiskar1/pr-tracker is:pr is:merged "${title}" in:title`;
        const data = appData([a]);
        data.preferences = { ...data.preferences, customQuery: query(a.title) };
        const page = await openSeededPopup(github, { data });
        pages.push(page);
        const notifications = () =>
            page.evaluate(() => chrome.notifications.getAll());
        for (const pr of [b, a]) {
            github.setScenario({ pullRequests: [pr] });
            await setQueryInput(page, query(pr.title));
            await page.click(saveQuery);
            await waitForText(page, 'li', pr.title);
            await waitForDashboard(page);

            const stored = await readAppData(page);
            expect(stored.preferences?.customQuery).toBe(query(pr.title));
            expect(stored.oldPullRequests?.map(({ id }) => id)).toEqual([
                pr.id,
            ]);
            expect(stored.pendingNotificationPullRequestIds).toEqual([]);
            expect(await notifications()).toEqual({});
        }

        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitForDashboard(page);
        await waitForText(page, 'li', a.title);
        expect(await notifications()).toEqual({});

        const newMatch = {
            ...REFRESHED_PRS[0],
            state: 'closed',
            title: `${a.title} follow-up`,
        };
        github.setScenario({ pullRequests: [a, newMatch] });
        await resetManualRefreshThrottle();
        await page.click(refreshButton);
        await waitForText(page, 'li', newMatch.title);
        await waitForDashboard(page);
        expect(Object.keys(await notifications())).toHaveLength(1);
        expect(
            (await readAppData(page)).pendingNotificationPullRequestIds
        ).toEqual([]);
    });

    it('supersedes an in-flight background check when the popup saves a different query', async () => {
        const page = await openSeededPopup(github, { data: dataWithQuery() });
        pages.push(page);
        const before = await readAppData(page);
        github.resetRequests();
        const pause = github.pauseNextUserRequest();
        const active = page.evaluate(() =>
            chrome.runtime.sendMessage({ type: 'CHECK_PRS', manual: true })
        );
        try {
            await pause.reached;
            await setQueryInput(page, nextQuery);
            await page.click(saveQuery);
            await waitForText(
                page,
                '[role="status"]',
                'Results from previous query'
            );
            const selected = await readAppData(page);
            expect(selected.preferences?.customQuery).toBe(nextQuery);
            expect(selected.snapshotQuery).toBe(savedQuery);
            expect(selected.pullRequests).toEqual(before.pullRequests);
            expect(selected.lastSuccessfulRefreshAt).toBe(
                before.lastSuccessfulRefreshAt
            );
            expect(github.requests).toEqual(['https://api.github.com/user']);
            github.setScenario({ pullRequests: REFRESHED_PRS });
        } finally {
            pause.release();
            await active;
        }
        await waitForText(page, 'li', REFRESHED_PRS[0].title);
        await waitForDashboard(page);
        expect(
            github.requests
                .filter((url) => url.includes('/search/issues'))
                .map((url) => new URL(url).searchParams.get('q'))
        ).toEqual([nextQuery]);
        const updated = await readAppData(page);
        expect(updated.snapshotQuery).toBeUndefined();
        expect(updated.oldPullRequests?.map((pr) => pr.id)).toEqual(
            REFRESHED_PRS.map((pr) => pr.id)
        );
    });

    it('retains encrypted results and badge during an interruption and recovers the selected query after expiry', async () => {
        const page = await openSeededPopup(github, { data: dataWithQuery() });
        pages.push(page);
        github.setScenario({
            pullRequests: POPULATED_PRS,
            detailEtag: '"initial"',
        });
        await page.evaluate(() =>
            chrome.runtime.sendMessage({ type: 'CHECK_PRS', manual: true })
        );
        await resetManualRefreshThrottle();
        const ciphertext = () =>
            page.evaluate(() =>
                chrome.storage.local.get([
                    'encryptedAppData',
                    'appDataIv',
                    'encryptedDetailCache',
                    'detailCacheIv',
                ])
            );
        const saved = await ciphertext();
        expect(saved.encryptedDetailCache).toBeTruthy();
        const before = await readAppData(page);
        const badge = () => page.evaluate(() => chrome.action.getBadgeText({}));
        const originalBadge = await badge();
        expect(originalBadge).toBe(String(before.pullRequests.length));
        const key = 'prtracker_github_rate_limit_cooldown';
        github.resetRequests();
        github.setScenario({
            pullRequests: Array.from({ length: 100 }, (_, i) => ({
                ...REFRESHED_PRS[0],
                id: 1000 + i,
            })),
            detailEtag: '"new"',
            reviewStatus: 429,
        });
        await page.click(refreshButton);
        await waitForText(page, '[role="alert"]', 'rate limit');
        await waitForDashboard(page);
        expect(await readAppData(page)).toEqual(before);
        expect(await ciphertext()).toEqual(saved);
        expect(github.requests.some((url) => url.includes('/reviews?'))).toBe(
            true
        );
        expect(github.detailRequests).toHaveLength(4);
        const cooldown = await page.evaluate(
            async (key) => (await chrome.storage.local.get(key))[key],
            key
        );
        expect(cooldown.nextAllowedAt).toBeGreaterThan(Date.now());
        github.resetRequests();
        await setQueryInput(page, nextQuery);
        await page.click(saveQuery);
        await waitForText(page, '[role="alert"]', 'rate limited until');
        await waitForText(
            page,
            '[role="status"]',
            'Results from previous query'
        );
        await waitForDashboard(page);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitForDashboard(page);
        await waitForText(
            page,
            '[role="status"]',
            'Results from previous query'
        );
        expect(await page.$('[data-testid="last-checked"]')).toBeNull();
        expect((await readAppData(page)).preferences?.customQuery).toBe(
            nextQuery
        );
        expect(await badge()).toBe(originalBadge);
        expect(github.requests).toEqual([]);
        await page.evaluate(
            async ({ key, cooldown }) =>
                chrome.storage.local.set({
                    [key]: { ...cooldown, nextAllowedAt: Date.now() - 1 },
                }),
            { key, cooldown }
        );
        github.setScenario({ pullRequests: REFRESHED_PRS });
        await page.click(refreshButton);
        await waitForText(page, 'li', REFRESHED_PRS[0].title);
        await waitForDashboard(page);
        await waitForText(
            page,
            '[data-testid="last-checked"]',
            'Checked just now'
        );
        expect((await readAppData(page)).snapshotQuery).toBeUndefined();
        expect(await badge()).toBe(String(REFRESHED_PRS.length));
        expect(
            await page.evaluate((key) => chrome.storage.local.get(key), key)
        ).toEqual({});
    });

    it.each([200, 503])(
        'uses skeletons during an empty-cache refresh and settles after HTTP %i',
        async (searchStatus) => {
            const page = await openSeededPopup(github, { data: appData([]) });
            pages.push(page);
            await waitForText(page, 'p', emptyMessage);
            await page.emulateMediaFeatures([
                { name: 'prefers-reduced-motion', value: 'no-preference' },
            ]);
            github.setScenario({ pullRequests: [], searchStatus });

            const pause = github.pauseNextUserRequest();
            try {
                await page.click(refreshButton);
                await pause.reached;
                await page.waitForSelector(
                    `${refreshButton}[aria-busy="true"]`
                );
                await waitForText(
                    page,
                    '[role="status"]',
                    'Loading pull requests'
                );
                expect(await page.$(refreshSweep)).toBeNull();
                expect(
                    await page.$$eval(
                        'p',
                        (elements, message) =>
                            elements.some(
                                (element) => element.textContent === message
                            ),
                        emptyMessage
                    )
                ).toBe(false);
                expect(
                    await page.$eval('.pr-loading', (skeletons) =>
                        skeletons
                            .getAnimations({ subtree: true })
                            .map(
                                (animation) =>
                                    animation.effect?.getTiming().duration
                            )
                    )
                ).toEqual([2400]);
                expect(
                    await page.$eval(
                        '.refresh-in-progress',
                        (icon) => getComputedStyle(icon).animationName
                    )
                ).toBe('spin');
            } finally {
                pause.release();
            }

            await waitForDashboard(page);
            await waitForText(page, 'p', emptyMessage);
            if (searchStatus === 503) {
                await waitForText(page, '[role="alert"]', '503');
            }
            expect(await page.$('.pr-loading')).toBeNull();
            expect(await page.$('.refresh-in-progress')).toBeNull();
        }
    );

    it('stores canonical details encrypted and revalidates them with ETags', async () => {
        const page = await openSeededPopup(github, {
            data: appData([POPULATED_PRS[0]]),
        });
        pages.push(page);
        github.setScenario({
            pullRequests: [POPULATED_PRS[0]],
            detailEtag: '"detail-v1"',
        });
        await page.click('[aria-label="Refresh Pull Requests"]');
        await expect
            .poll(async () =>
                page.evaluate(async () => {
                    const stored = await chrome.storage.local.get([
                        'encryptedDetailCache',
                        'detailCacheIv',
                    ]);
                    return (
                        typeof stored.encryptedDetailCache === 'string' &&
                        Array.isArray(stored.detailCacheIv)
                    );
                })
            )
            .toBe(true);
        await waitForDashboard(page);
        const ciphertext = await page.evaluate(
            async () =>
                (await chrome.storage.local.get('encryptedDetailCache'))
                    .encryptedDetailCache as string
        );
        expect(ciphertext).not.toContain(POPULATED_PRS[0].title);
        github.resetRequests();
        await resetManualRefreshThrottle();
        await page.evaluate(async () =>
            chrome.runtime.sendMessage({ type: 'CHECK_PRS', manual: true })
        );
        await expect
            .poll(() =>
                github.detailRequests.some((request) => request.status === 304)
            )
            .toBe(true);
        expect(github.detailRequests).toContainEqual({
            ifNoneMatch: '"detail-v1"',
            status: 304,
        });
        expect(github.requests.some((url) => url.includes('/reviews?'))).toBe(
            true
        );
        expect(
            github.requests.some((url) => url.includes('/check-runs?'))
        ).toBe(true);
        expect((await readAppData(page)).pullRequests[0].title).toBe(
            POPULATED_PRS[0].title
        );

        github.setScenario({
            pullRequests: [POPULATED_PRS[0], POPULATED_PRS[1]],
            detailEtag: '"detail-v2"',
            detailStatusByPrId: { [POPULATED_PRS[1].id]: 503 },
        });
        await resetManualRefreshThrottle();
        await page.evaluate(async () =>
            chrome.runtime.sendMessage({ type: 'CHECK_PRS', manual: true })
        );
        expect(
            await page.evaluate(
                async () =>
                    (await chrome.storage.local.get('encryptedDetailCache'))
                        .encryptedDetailCache
            )
        ).toBe(ciphertext);
        expect((await readAppData(page)).pullRequests).toHaveLength(1);
    });

    it('shows no check for legacy cached data and updates the open popup after a background check', async () => {
        const page = await openSeededPopup(github, {
            data: appData([POPULATED_PRS[0]]),
        });
        pages.push(page);
        // Authentication restoration requests a check. Await it before loading
        // a legacy cache to prove that cache loading itself records no success.
        await page.evaluate(() =>
            chrome.runtime.sendMessage({ type: 'CHECK_PRS' })
        );
        await writeAppData(page, appData([POPULATED_PRS[0]]));
        await waitForText(
            page,
            '[data-testid="last-checked"]',
            'Not checked yet'
        );
        expect(
            (await readAppData(page)).lastSuccessfulRefreshAt
        ).toBeUndefined();
        await page.evaluate(async () => {
            await chrome.runtime.sendMessage({
                type: 'TEST_RESET_BACKGROUND_STATE',
            });
            await chrome.runtime.sendMessage({
                type: 'CHECK_PRS',
                manual: false,
            });
        });
        await waitForText(
            page,
            '[data-testid="last-checked"]',
            'Checked just now'
        );
        const stored = await readAppData(page);
        expect(stored.lastSuccessfulRefreshAt).toBe(stored.lastUpdated);
        expect(stored.lastSuccessfulRefreshAt).toBeDefined();
        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitForText(
            page,
            '[data-testid="last-checked"]',
            'Checked just now'
        );
        expect((await readAppData(page)).lastSuccessfulRefreshAt).toBe(
            stored.lastSuccessfulRefreshAt
        );
    });

    it('preserves the cached snapshot when one required PR detail fails, then recovers', async () => {
        const cached = appData([POPULATED_PRS[0], POPULATED_PRS[1]]);
        const page = await openSeededPopup(github, { data: cached });
        pages.push(page);
        const persistedBeforeFailure = await readAppData(page);
        const latestPrs = [
            {
                ...POPULATED_PRS[0],
                title: 'Recovered complete PR detail',
            },
            POPULATED_PRS[1],
        ];
        github.setScenario({
            pullRequests: latestPrs,
            detailStatusByPrId: { [POPULATED_PRS[1].id]: 503 },
        });
        await page.click('[aria-label="Refresh Pull Requests"]');
        await waitForText(
            page,
            '[role="alert"]',
            'could not be refreshed completely'
        );
        await waitForDashboard(page);

        expect(await readAppData(page)).toEqual(persistedBeforeFailure);
        expect(await page.$$('li')).toHaveLength(
            persistedBeforeFailure.pullRequests.length
        );
        await waitForText(page, 'li', POPULATED_PRS[0].title);

        github.setScenario({ pullRequests: latestPrs });
        await resetManualRefreshThrottle();
        await page.click('[aria-label="Refresh Pull Requests"]');
        await waitForText(page, 'li', latestPrs[0].title);
        await waitForDashboard(page);

        await expect
            .poll(async () => {
                const data = await readAppData(page);
                return data.oldPullRequests?.map((pr) => pr.title);
            })
            .toEqual(latestPrs.map((pr) => pr.title));

        const recovered = await readAppData(page);
        expect(recovered.pullRequests.map((pr) => pr.id)).toEqual(
            latestPrs.map((pr) => pr.id)
        );
        expect(recovered.oldPullRequests?.map((pr) => pr.title)).toEqual(
            latestPrs.map((pr) => pr.title)
        );
    });

    it('resets manual and notification throttles between scenarios', async () => {
        const initialPrs = [POPULATED_PRS[0]];
        const refreshedPrs = [POPULATED_PRS[0], POPULATED_PRS[1]];

        const firstPage = await openSeededPopup(github, {
            data: appData(initialPrs),
        });
        pages.push(firstPage);
        github.setScenario({ pullRequests: refreshedPrs });
        github.resetRequests();

        await firstPage.click('[aria-label="Refresh Pull Requests"]');
        await waitForText(firstPage, 'li', POPULATED_PRS[1].title);
        await expect
            .poll(
                async () =>
                    Object.keys(
                        await firstPage.evaluate(() =>
                            chrome.notifications.getAll()
                        )
                    ).length
            )
            .toBe(1);

        await firstPage.close();
        pages.pop();

        const secondPage = await openSeededPopup(github, {
            data: appData(initialPrs),
        });
        pages.push(secondPage);
        expect(
            Object.keys(
                await secondPage.evaluate(() => chrome.notifications.getAll())
            )
        ).toHaveLength(0);
        github.setScenario({ pullRequests: refreshedPrs });
        github.resetRequests();

        await secondPage.click('[aria-label="Refresh Pull Requests"]');
        await waitForText(secondPage, 'li', POPULATED_PRS[1].title);

        expect(github.requests).toContain('https://api.github.com/user');
        await expect
            .poll(
                async () =>
                    Object.keys(
                        await secondPage.evaluate(() =>
                            chrome.notifications.getAll()
                        )
                    ).length
            )
            .toBe(1);
    });
});
