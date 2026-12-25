import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Page } from 'puppeteer';
import {
    installGitHubApiMock,
    mockTokenValidation,
    openCleanPopup,
    seedEncryptedState,
    waitForDashboard,
    waitForText,
    type GitHubMock,
} from './harness.js';
import { POPULATED_PRS, TEST_PASSWORD, TEST_TOKEN } from './fixtures.js';

const passwordButton = '[aria-label="Sign In"]';
const setupButton = '[aria-label="Create Password"]';

// Hold popup calls at their native boundary, without replacing their results.
async function gatePopupCalls(page: Page, calls: string[]) {
    await page.evaluateOnNewDocument((initialCalls) => {
        const gated = new Set(initialCalls);
        const waiters = new Map<string, Array<() => void>>();
        window.addEventListener('test-gate-popup-call', (event) => {
            gated.add((event as CustomEvent<string>).detail);
        });
        window.addEventListener('test-release-popup-call', (event) => {
            const name = (event as CustomEvent<string>).detail;
            gated.delete(name);
            waiters.get(name)?.forEach((release) => release());
            waiters.delete(name);
        });
        const wait = (name: string) =>
            new Promise<void>((release) => {
                const queue = waiters.get(name) ?? [];
                queue.push(release);
                waiters.set(name, queue);
            });
        const get = chrome.storage.local.get.bind(chrome.storage.local);
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        Object.defineProperty(chrome.storage.local, 'get', {
            value: (...args: Parameters<typeof get>) => {
                const keys = args[0];
                const name = Array.isArray(keys) ? keys[0] : keys;
                return typeof name === 'string' && gated.has(name)
                    ? wait(name).then(() => get(...args))
                    : get(...args);
            },
        });
        let checks = 0;
        Object.defineProperty(chrome.runtime, 'sendMessage', {
            value: (...args: Parameters<typeof send>) => {
                const name = (args[0] as { type?: string })?.type;
                if (name === 'CHECK_PRS') {
                    document.documentElement.dataset.testPrChecks = String(
                        ++checks
                    );
                }
                return name && gated.has(name)
                    ? wait(name).then(() => send(...args))
                    : send(...args);
            },
        });
    }, calls);
    await page.reload({ waitUntil: 'domcontentloaded' });
    return {
        gate: (name: string) =>
            page.evaluate(
                (key) =>
                    window.dispatchEvent(
                        new CustomEvent('test-gate-popup-call', { detail: key })
                    ),
                name
            ),
        release: (name: string) =>
            page.evaluate(
                (key) =>
                    window.dispatchEvent(
                        new CustomEvent('test-release-popup-call', {
                            detail: key,
                        })
                    ),
                name
            ),
    };
}

async function expectDashboardSkeletons(page: Page) {
    await page.waitForSelector('html[data-screen="prlist"] .pr-loading');
    await waitForText(page, '[role="status"]', 'Loading pull requests');
    expect(await page.$$('li')).toHaveLength(0);
    expect(await page.$('.screen-auth')).toBeNull();
    expect(
        await page.evaluate(() =>
            document.body.textContent?.includes('No pull requests found')
        )
    ).toBe(false);
}

const initialCheckCount = (page: Page) =>
    page.evaluate(() =>
        Number(document.documentElement.dataset.testPrChecks ?? 0)
    );

describe('authentication journeys', () => {
    let github: GitHubMock;
    const pages: Page[] = [];

    beforeAll(async () => {
        github = await installGitHubApiMock();
    });

    afterEach(async () => {
        await Promise.all(pages.splice(0).map((page) => page.close()));
    });

    afterAll(async () => {
        await Promise.all(pages.map((page) => page.close()));
        await github.close();
    });

    it('shows the initial login-needed state without credentials', async () => {
        const page = await openCleanPopup();
        pages.push(page);

        await expect(
            page.$eval('h2', (element) => element.textContent)
        ).resolves.toContain('GitHub Authentication');
        await expect(page.$('#githubToken')).resolves.not.toBeNull();
    });

    it('progresses from a scoped token through password setup to the dashboard', async () => {
        const page = await openCleanPopup();
        pages.push(page);
        github.setScenario({ pullRequests: POPULATED_PRS });
        const popup = await gatePopupCalls(page, ['SET_PASSWORD']);
        await waitForText(page, 'h2', 'GitHub Authentication');
        const stopMock = await mockTokenValidation(page);

        await page.type('#githubToken', TEST_TOKEN);
        await page.click('[aria-label="Save Token"]');
        await waitForText(page, 'h2', 'Create a Password');
        await page.type('#newPassword', TEST_PASSWORD);
        await page.type('#confirmNewPassword', 'different-password');
        await page.click(setupButton);
        await waitForText(page, '[role="alert"]', 'Passwords do not match');
        expect(await page.$('.screen-prlist')).toBeNull();
        expect(await initialCheckCount(page)).toBe(0);
        await page.$eval('#confirmNewPassword', (input) =>
            (input as HTMLInputElement).select()
        );
        await page.type('#confirmNewPassword', TEST_PASSWORD);
        await page.click('#rememberPassword');
        await page.click(setupButton);
        await page.waitForSelector(`${setupButton}:disabled[aria-busy="true"]`);
        await waitForText(page, setupButton, 'Setting up encryption');
        expect(
            await page.$('html[data-screen="auth"] .screen-auth')
        ).not.toBeNull();
        expect(await initialCheckCount(page)).toBe(0);

        const pause = github.pauseNextUserRequest();
        try {
            await popup.release('SET_PASSWORD');
            await pause.reached;
            await expectDashboardSkeletons(page);
        } finally {
            pause.release();
        }
        await waitForDashboard(page);
        await waitForText(page, 'li', POPULATED_PRS[0].title);
        expect(await initialCheckCount(page)).toBe(1);
        expect(
            await page.$eval(
                '[aria-label="Show Reviewed"]',
                (el) => (el as HTMLInputElement).checked
            )
        ).toBe(true);

        const session = await page.evaluate(() =>
            chrome.storage.session.get([
                'sessionPassword',
                'rememberPasswordFlag',
            ])
        );
        expect(session).toEqual({
            sessionPassword: TEST_PASSWORD,
            rememberPasswordFlag: true,
        });
        await stopMock();
    });

    it('rejects a token without the required repo scope', async () => {
        const page = await openCleanPopup();
        pages.push(page);
        const stopMock = await mockTokenValidation(page, {
            scopes: 'read:user',
        });

        await page.type('#githubToken', TEST_TOKEN);
        await page.click('[aria-label="Save Token"]');
        await waitForText(page, '[role="alert"]', 'Token needs "repo" scope');
        expect(await page.$('#newPassword')).toBeNull();
        await stopMock();
    });

    it('shows an invalid-token error without leaving the login screen', async () => {
        const page = await openCleanPopup();
        pages.push(page);
        const stopMock = await mockTokenValidation(page, { status: 401 });

        await page.type('#githubToken', 'invalid-fixture-token');
        await page.click('[aria-label="Save Token"]');
        await waitForText(page, '[role="alert"]', 'Invalid GitHub token');
        expect(await page.$('#githubToken')).not.toBeNull();
        await stopMock();
    });

    it('shows a rate-limit error without leaving the login screen', async () => {
        const page = await openCleanPopup();
        pages.push(page);
        const stopMock = await mockTokenValidation(page, {
            status: 429,
            headers: { 'retry-after': '90' },
            body: {
                message: 'You have exceeded a secondary rate limit.',
            },
        });

        await page.type('#githubToken', TEST_TOKEN);
        await page.click('[aria-label="Save Token"]');
        await waitForText(page, '[role="alert"]', 'rate limiting requests');
        expect(await page.$('#githubToken')).not.toBeNull();
        expect(await page.$('#newPassword')).toBeNull();
        await expect(
            page.$eval(
                '#githubToken',
                (input) => (input as HTMLInputElement).value
            )
        ).resolves.toBe(TEST_TOKEN);
        await stopMock();
    });

    it('requires and validates the password for an existing encrypted token', async () => {
        const page = await openCleanPopup();
        pages.push(page);
        await seedEncryptedState(page, { remember: false });
        github.setScenario({ pullRequests: POPULATED_PRS });
        const popup = await gatePopupCalls(page, ['encryptedAppData']);
        await waitForText(page, 'h2', 'Enter Password');

        await popup.gate('encryptionTestVector');
        await page.type('#currentPassword', 'incorrect-password');
        await page.click(passwordButton);
        await page.waitForSelector(
            `${passwordButton}:disabled[aria-busy="true"]`
        );
        await waitForText(page, passwordButton, 'Verifying password');
        expect(
            await page.$('html[data-screen="auth"] #currentPassword')
        ).not.toBeNull();
        expect(await page.$('.screen-prlist')).toBeNull();
        await popup.release('encryptionTestVector');
        await waitForText(page, '[role="alert"]', 'Incorrect password');
        expect(await page.$(`${passwordButton}:enabled`)).not.toBeNull();
        expect(await initialCheckCount(page)).toBe(0);
        expect(await page.$('.screen-prlist')).toBeNull();

        await page.$eval('#currentPassword', (input) =>
            (input as HTMLInputElement).select()
        );
        await page.type('#currentPassword', TEST_PASSWORD);
        const pause = github.pauseNextUserRequest();
        try {
            await page.click(passwordButton);
            await pause.reached;
            await expectDashboardSkeletons(page);
            await popup.release('encryptedAppData');
            await waitForText(page, 'li', POPULATED_PRS[0].title);
        } finally {
            pause.release();
        }
        await waitForDashboard(page);
        await waitForText(page, 'li', POPULATED_PRS[0].title);
        expect(await initialCheckCount(page)).toBe(1);
    });

    it('restores a remembered encrypted session directly to the dashboard', async () => {
        const page = await openCleanPopup();
        pages.push(page);
        github.setScenario({ pullRequests: POPULATED_PRS });
        await seedEncryptedState(page);
        const popup = await gatePopupCalls(page, [
            'GET_REMEMBERED_PASSWORD',
            'encryptedAppData',
        ]);

        await waitForText(page, 'p', 'Loading PR Tracker...');
        expect(await page.$('.screen-prlist')).toBeNull();
        expect(await initialCheckCount(page)).toBe(0);
        await popup.release('GET_REMEMBERED_PASSWORD');
        await expectDashboardSkeletons(page);
        await popup.release('encryptedAppData');
        await waitForDashboard(page);
        await waitForText(page, 'li', POPULATED_PRS[0].title);
        expect(await page.$('#currentPassword')).toBeNull();
        expect(await initialCheckCount(page)).toBe(1);
    });
});
