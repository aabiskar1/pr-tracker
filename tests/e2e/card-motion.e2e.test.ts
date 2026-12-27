import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Page } from 'puppeteer';
import type { PullRequest } from '../../src/types';
import { appData, POPULATED_PRS } from './fixtures.js';
import {
    installGitHubApiMock,
    openSeededPopup,
    readAppData,
    resetManualRefreshThrottle,
    waitForDashboard,
    waitForText,
    writeAppData,
    type GitHubMock,
} from './harness.js';

const [base, draft] = POPULATED_PRS;
const card = (id: number) => `[data-pr-id="${id}"]`;
const group = (repository: string) =>
    `[data-repository-group="acme/${repository}"]`;
const search = '[aria-label="Search Pull Requests"]';
const draftsFilter = 'label:has([aria-label="Show Drafts"])';

const discovery = (source: PullRequest, id: number): PullRequest => ({
    ...source,
    id,
    title: `Discovered PR ${id}`,
    html_url: source.html_url.replace(/\d+$/, String(id)),
    created_at: '2026-01-16T12:00:00.000Z',
});

async function observeMotion(page: Page, pauseExits = false) {
    page.setDefaultTimeout(8000);
    await page.emulateMediaFeatures([
        { name: 'prefers-reduced-motion', value: 'no-preference' },
    ]);
    await page.$eval('.pr-results-reveal', async (element) => {
        await Promise.allSettled(
            element.getAnimations().map((item) => item.finished)
        );
    });
    await page.evaluate((pause) => {
        document.documentElement.dataset.cardArrivals = '';
        document.addEventListener('animationstart', (event) => {
            const target = event.target;
            if (!(target instanceof HTMLElement) || !target.dataset.prId)
                return;
            if (event.animationName === 'pr-results-in') {
                document.documentElement.dataset.cardArrivals +=
                    target.dataset.prId + ',';
            }
            if (pause && event.animationName === 'pr-card-out') {
                target
                    .getAnimations()
                    .forEach((animation) => animation.pause());
                target.dataset.exitPaused = 'true';
            }
        });
    }, pauseExits);
}

const arrivals = (page: Page) =>
    page.evaluate(() => document.documentElement.dataset.cardArrivals);

const settleFrames = (page: Page) =>
    page.evaluate(
        () =>
            new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                    requestAnimationFrame(() => resolve())
                )
            )
    );

describe('PR arrival and visibility motion', () => {
    let github: GitHubMock;
    let page: Page;

    beforeAll(async () => {
        github = await installGitHubApiMock();
    });
    afterEach(async () => {
        await page?.close();
    });
    afterAll(async () => {
        await github.close();
    });

    it('reveals a genuinely new PR on refresh and keeps the existing card instance', async () => {
        page = await openSeededPopup(github, { data: appData([base]) });
        await observeMotion(page);
        const existing = await page.$(card(base.id));
        const newPr = discovery(base, 801);
        github.setScenario({ pullRequests: [newPr, base] });
        await resetManualRefreshThrottle();
        await page.click('[aria-label="Refresh Pull Requests"]');
        await page.waitForSelector(card(newPr.id));
        await expect.poll(() => arrivals(page)).toBe('801,');
        expect(await existing?.evaluate((element) => element.isConnected)).toBe(
            true
        );
        await waitForDashboard(page);

        // A sort, search remount, and another successful refresh of the same IDs
        // keep the animation history unchanged.
        await page.select('[aria-label="Sort pull requests"]', 'oldest');
        await page.type(search, 'no matching pull requests');
        await waitForText(page, 'p', 'No pull requests found');
        await page.$eval(search, (input) =>
            (input as HTMLInputElement).select()
        );
        await page.keyboard.press('Backspace');
        await page.waitForSelector(card(newPr.id));
        await resetManualRefreshThrottle();
        await page.evaluate(() =>
            chrome.runtime.sendMessage({ type: 'CHECK_PRS', manual: true })
        );
        await settleFrames(page);
        expect(await arrivals(page)).toBe('801,');
    });

    it('only reveals visible discoveries in grouped mode, including after later expansion and filtering', async () => {
        page = await openSeededPopup(github, { data: appData([base, draft]) });
        await page.select('[name="pr-grouping"]', 'repository');
        await page.click(
            `${group(draft.repository.name)} button[aria-expanded]`
        );
        await page.waitForSelector(card(draft.id), { hidden: true });
        await page.locator(draftsFilter).click();
        // The fixture rewrite must preserve both independently queued choices.
        await expect
            .poll(async () => (await readAppData(page)).preferences, {
                timeout: 5000,
            })
            .toMatchObject({
                filters: { showDrafts: false },
                grouping: {
                    mode: 'repository',
                    collapsedRepositories: [`acme/${draft.repository.name}`],
                },
            });
        await observeMotion(page);

        const cached = await readAppData(page);
        const visiblePr = discovery(base, 811);
        const collapsedPr = discovery({ ...draft, draft: false }, 812);
        const filteredPr = discovery({ ...base, draft: true }, 813);
        await writeAppData(page, {
            ...cached,
            pullRequests: [visiblePr, collapsedPr, filteredPr, base, draft],
            lastSuccessfulRefreshAt: '2026-12-25T12:00:01.000Z',
        });
        await expect.poll(() => arrivals(page)).toBe('811,');
        const collapsedToggle = `${group(draft.repository.name)} button[aria-expanded="false"]`;
        await page.locator(collapsedToggle).click();
        await page.waitForSelector(card(collapsedPr.id));
        await page.locator(draftsFilter).click();
        await page.waitForSelector(card(filteredPr.id));
        await settleFrames(page);
        expect(await arrivals(page)).toBe('811,');
    });

    it('skips a large discovery batch and further arrivals with reduced motion', async () => {
        page = await openSeededPopup(github, { data: appData([base]) });
        await observeMotion(page);
        const batch = Array.from({ length: 40 }, (_, index) =>
            discovery(base, 850 + index)
        );
        const cached = await readAppData(page);
        await writeAppData(page, {
            ...cached,
            pullRequests: [...batch, base],
            lastSuccessfulRefreshAt: '2026-12-25T12:00:01.000Z',
        });
        await page.waitForFunction(
            () => document.querySelectorAll('[data-pr-id]').length === 41
        );
        await settleFrames(page);
        expect(await arrivals(page)).toBe('');

        await page.emulateMediaFeatures([
            { name: 'prefers-reduced-motion', value: 'reduce' },
        ]);
        await writeAppData(page, {
            ...cached,
            pullRequests: [discovery(base, 901), ...batch, base],
            lastSuccessfulRefreshAt: '2026-12-25T12:00:02.000Z',
        });
        await page.waitForSelector(card(901));
        await page.click(`${card(901)} [aria-label="Hide PR"]`);
        await page.waitForSelector(card(901), { hidden: true });
        expect(await page.$('.pr-card-exiting')).toBeNull();
        expect(await arrivals(page)).toBe('');
    });

    it.each(['none', 'repository'] as const)(
        'persists immediately while the departing card is retained and inert in %s view',
        async (mode) => {
            page = await openSeededPopup(github, { data: appData([base]) });
            await page.select('[name="pr-grouping"]', mode);
            await settleFrames(page);
            await observeMotion(page, true);
            const selector = card(base.id);
            await page.click(`${selector} [aria-label="Hide PR"]`);
            await page.waitForSelector(`${selector}[inert][data-exit-paused]`);
            await waitForText(
                page,
                '[data-testid="grouping-summary"]',
                '0 PRs'
            );
            await expect
                .poll(
                    async () => (await readAppData(page)).pullRequests[0].hidden
                )
                .toBe(true);
            expect(
                await page.$eval(selector, (element) => {
                    const animation = element
                        .getAnimations()
                        .find(
                            (item) =>
                                (item as CSSAnimation).animationName ===
                                'pr-card-out'
                        );
                    if (!animation)
                        throw new Error('Card exit animation missing');
                    const effect = animation.effect as KeyframeEffect;
                    return {
                        pointerEvents: getComputedStyle(element).pointerEvents,
                        duration: effect.getTiming().duration,
                        transform: effect.getKeyframes().at(-1)?.transform,
                    };
                })
            ).toEqual({
                pointerEvents: 'none',
                duration: 150,
                transform: 'scale(0.98)',
            });
            await page.$eval(selector, (element) =>
                element
                    .getAnimations()
                    .forEach((animation) => animation.finish())
            );
            await page.waitForSelector(selector, { hidden: true });
            await waitForText(page, 'p', 'No pull requests found');

            await page.click('[aria-label="Show Hidden"]');
            await page.waitForSelector(`${selector}[data-hidden-pr="true"]`);
            const visibleCard = await page.$(selector);
            const unhide = `${selector} [aria-label="Unhide PR"]:not([aria-disabled="true"])`;
            await page.waitForSelector(unhide);
            await page.click(unhide);
            await page.waitForSelector(
                `${selector}:not([data-hidden-pr]):not([inert])`
            );
            await expect
                .poll(
                    async () => (await readAppData(page)).pullRequests[0].hidden
                )
                .toBe(false);
            const hide = `${selector} [aria-label="Hide PR"]:not([aria-disabled="true"])`;
            await page.waitForSelector(hide);
            await page.click(hide);
            await page.waitForSelector(
                `${selector}[data-hidden-pr="true"]:not([inert])`
            );
            expect(
                await visibleCard?.evaluate((element) => element.isConnected)
            ).toBe(true);
            expect(await page.$('.pr-card-exiting')).toBeNull();
            expect(await arrivals(page)).toBe('');
        }
    );

    it('restores the same card and cancels its exit when a hide is rejected', async () => {
        page = await openSeededPopup(github, { data: appData([base]) });
        await page.evaluateOnNewDocument(() => {
            const send = chrome.runtime.sendMessage.bind(chrome.runtime);
            Object.defineProperty(chrome.runtime, 'sendMessage', {
                value: (...args: Parameters<typeof send>) => {
                    const message = args[0] as { mutation?: { kind: string } };
                    if (message.mutation?.kind === 'set-hidden') {
                        return new Promise<boolean>((resolve) =>
                            window.addEventListener(
                                'reject-hide',
                                () => resolve(false),
                                { once: true }
                            )
                        );
                    }
                    return send(...args);
                },
            });
        });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await waitForDashboard(page);
        await observeMotion(page, true);
        const selector = card(base.id);
        const existing = await page.$(selector);
        await page.click(`${selector} [aria-label="Hide PR"]`);
        await page.waitForSelector(`${selector}[inert][data-exit-paused]`);
        await page.evaluate(() =>
            window.dispatchEvent(new Event('reject-hide'))
        );
        await page.waitForSelector(
            `${selector}:not([inert]) [aria-label="Hide PR"]`
        );
        await waitForText(
            page,
            '[role="alert"]',
            'Could not update the pull request visibility'
        );
        await waitForText(page, '[data-testid="grouping-summary"]', '1 PR');
        expect(await existing?.evaluate((element) => element.isConnected)).toBe(
            true
        );
        expect(await page.$('.pr-card-exiting')).toBeNull();
        expect(await arrivals(page)).toBe('');
    });
});
