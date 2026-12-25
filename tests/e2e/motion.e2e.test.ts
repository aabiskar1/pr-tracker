import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'puppeteer';
import { expect, it } from 'vitest';
import {
    installGitHubApiMock,
    openCleanPopup,
    seedEncryptedState,
    waitForDashboard,
    waitForText,
} from './harness.js';
import { POPULATED_PRS } from './fixtures.js';

async function capture(page: Page, name: string) {
    const directory = process.env.MOTION_CAPTURE_DIR;
    if (!directory) return;
    await mkdir(directory, { recursive: true });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(directory, `${name}.png`) });
}

it.each(['light', 'dark'] as const)(
    'shows one coordinated initial shimmer and keeps motion optional in %s',
    async (theme) => {
        const github = await installGitHubApiMock();
        let page: Page | undefined;
        try {
            github.setScenario({ pullRequests: POPULATED_PRS });
            page = await openCleanPopup();
            await seedEncryptedState(page, { theme });
            await page.setViewport({ width: 750, height: 600 });
            await page.emulateMediaFeatures([
                { name: 'prefers-reduced-motion', value: 'no-preference' },
            ]);
            await page.evaluateOnNewDocument(() => {
                const get = chrome.storage.local.get.bind(chrome.storage.local);
                let release: () => void;
                const paused = new Promise<void>((resolve) => {
                    release = resolve;
                });
                window.addEventListener(
                    'release-initial-PR-load',
                    () => release(),
                    {
                        once: true,
                    }
                );
                Object.defineProperty(chrome.storage.local, 'get', {
                    configurable: true,
                    value: (...args: Parameters<typeof get>) => {
                        const keys = args[0];
                        if (
                            Array.isArray(keys) &&
                            keys.includes('encryptedAppData')
                        ) {
                            return paused.then(() => get(...args));
                        }
                        return get(...args);
                    },
                });
            });
            await page.reload({ waitUntil: 'domcontentloaded' });
            await waitForText(page, '[role="status"]', 'Loading pull requests');
            expect(await page.$$('li')).toHaveLength(0);
            expect(
                await page.$eval('.pr-loading', (skeletons) => {
                    const animations = skeletons.getAnimations({
                        subtree: true,
                    });
                    for (const animation of animations) {
                        animation.pause();
                        animation.currentTime = 1200;
                    }
                    return animations.map(
                        (animation) => animation.effect?.getTiming().duration
                    );
                })
            ).toEqual([2400]);
            const skeletonTop = await page.$eval(
                '.pr-loading',
                (el) => el.getBoundingClientRect().top
            );
            await capture(page, `${theme}-skeleton`);
            await page.emulateMediaFeatures([
                { name: 'prefers-reduced-motion', value: 'reduce' },
            ]);
            expect(
                await page.$eval(
                    '.pr-loading-shape',
                    (shape) => getComputedStyle(shape).backgroundImage
                )
            ).toBe('none');
            expect(
                await page.$eval(
                    '.pr-loading',
                    (skeletons) =>
                        skeletons.getAnimations({ subtree: true }).length
                )
            ).toBe(0);
            await page.emulateMediaFeatures([
                { name: 'prefers-reduced-motion', value: 'no-preference' },
            ]);
            await page.evaluate(() => {
                window.dispatchEvent(new Event('release-initial-PR-load'));
            });
            await waitForDashboard(page);
            await page.waitForSelector('.pr-results-reveal li');
            expect(await page.$('.pr-loading')).toBeNull();
            await page.$eval('.pr-results-reveal', async (list) => {
                await Promise.all(
                    list.getAnimations().map((animation) => animation.finished)
                );
            });
            expect(
                await page.$eval(
                    '.pr-results-reveal .container',
                    (el) => el.getBoundingClientRect().top
                )
            ).toBe(skeletonTop);

            await page.hover('.reviewer-avatar');
            await expect
                .poll(
                    () =>
                        page!.$$eval(
                            '.reviewer-avatar',
                            ([avatar, neighbour]) => ({
                                hovered: avatar.matches(':hover'),
                                transform: getComputedStyle(avatar).transform,
                                zIndex: getComputedStyle(avatar).zIndex,
                                neighbourTransform:
                                    getComputedStyle(neighbour).transform,
                            })
                        ),
                    {
                        timeout: 5000,
                        message: 'Only the hovered reviewer avatar should lift',
                    }
                )
                .toEqual({
                    hovered: true,
                    transform: 'matrix(1.1, 0, 0, 1.1, 0, -3)',
                    zIndex: '1',
                    neighbourTransform: 'none',
                });
            await capture(page, `${theme}-reviewer-hover`);

            const hidden = '[aria-label="Show Hidden"]';
            await page.focus(hidden);
            await page.keyboard.press('Space');
            await page.waitForFunction(() => {
                const input = document.querySelector<HTMLInputElement>(
                    '[aria-label="Show Hidden"]'
                );
                const tick =
                    input?.nextElementSibling?.querySelector('.checkbox-tick');
                return (
                    input?.checked &&
                    tick &&
                    getComputedStyle(tick).strokeDashoffset === '0px'
                );
            });
            expect(
                await page.$eval(hidden, (el) => el === document.activeElement)
            ).toBe(true);
            await page.$eval(hidden, (el) => {
                (el as HTMLInputElement).indeterminate = true;
            });
            expect(
                await page.$eval(
                    `${hidden} + svg .checkbox-mixed`,
                    (el) => getComputedStyle(el).opacity
                )
            ).toBe('1');
            await page.$eval(hidden, (el) => {
                (el as HTMLInputElement).indeterminate = false;
            });

            await page.emulateMediaFeatures([
                { name: 'prefers-reduced-motion', value: 'reduce' },
            ]);
            await page.click('button[aria-label="Settings"]');
            await page.waitForSelector(
                '[role="dialog"][aria-label="Settings"]'
            );
            await capture(page, `${theme}-settings`);
            await page.keyboard.press('Escape');
            await page.click('button[aria-label="Advanced CI filters"]');
            await page.waitForSelector(
                '[role="dialog"][aria-label="Advanced CI filters"]'
            );
            await capture(page, `${theme}-advanced`);
        } finally {
            await page?.close();
            await github.close();
        }
    }
);
