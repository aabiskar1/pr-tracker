import type { CDPSession, HTTPRequest, Page } from 'puppeteer';
import type { AppData, PullRequest, ThemePreference } from '../../src/types';
import { getBrowser, getExtensionId } from './setup.js';
import {
    appData,
    FIXED_UPDATED_AT,
    POPULATED_PRS,
    TEST_PASSWORD,
    TEST_TOKEN,
} from './fixtures.js';

type GitHubScenario = {
    pullRequests: PullRequest[];
    beforeResponse?: (url: string) => Promise<void> | undefined;
    detailEtag?: string;
    reviewHistoryByPrId?: Record<
        number,
        { user: { id: number }; state: string }[]
    >;
    userStatus?: number;
    searchStatus?: number;
    reviewStatus?: number;
    detailStatusByPrId?: Record<number, number>;
};

type PausedRequest = {
    requestId: string;
    request: { url: string; headers: Record<string, string> };
};

export type GitHubMock = {
    requests: string[];
    detailRequests: Array<{ ifNoneMatch: string | null; status: number }>;
    setScenario: (scenario: GitHubScenario) => void;
    resetRequests: () => void;
    pauseNextUserRequest: () => {
        reached: Promise<void>;
        release: () => void;
    };
    close: () => Promise<void>;
};

const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((resolvePromise) => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
};

const jsonBody = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64');

const fixtureRepository = (pr: PullRequest) =>
    pr.repository.full_name ??
    new URL(pr.html_url).pathname.split('/').slice(1, 3).join('/');
const prApiUrl = (pr: PullRequest) =>
    `https://api.github.com/repos/${fixtureRepository(pr)}/pulls/${pr.id}`;

export function responseFor(
    url: string,
    scenario: GitHubScenario
): { status: number; body: unknown; link?: string; etag?: string } {
    if (url === 'https://api.github.com/user') {
        return {
            status: scenario.userStatus ?? 200,
            body: { login: 'fixture-user', avatar_url: 'data:,' },
        };
    }

    if (url.includes('/search/issues')) {
        const query = new URL(url).searchParams.get('q') ?? '';
        const source = query.includes('reviewed-by:')
            ? 'reviewed'
            : query.includes('review-requested:')
              ? 'review-requested'
              : query.includes('author:')
                ? 'authored'
                : undefined;
        const items = scenario.pullRequests
            .filter(
                (pr) =>
                    !source ||
                    (pr.discoverySources
                        ? pr.discoverySources.includes(source)
                        : source === 'authored')
            )
            .map((pr) => ({ pull_request: { url: prApiUrl(pr) } }));
        const page = Number(new URL(url).searchParams.get('page') ?? 1);
        return {
            status: scenario.searchStatus ?? 200,
            body: {
                total_count: items.length,
                incomplete_results: false,
                items: items.slice((page - 1) * 100, page * 100),
            },
        };
    }

    const pr = scenario.pullRequests.find(
        (item) =>
            url === prApiUrl(item) ||
            url.startsWith(`${prApiUrl(item)}/`) ||
            url.includes(`/commits/fixed-sha-${item.id}/`)
    );
    if (!pr) return { status: 404, body: { message: 'Fixture not found' } };

    if (new URL(url).pathname === `${new URL(prApiUrl(pr)).pathname}/reviews`) {
        if (scenario.reviewStatus)
            return {
                status: scenario.reviewStatus,
                body: { message: 'Review unavailable' },
            };
        const history = scenario.reviewHistoryByPrId?.[pr.id];
        if (history) {
            const page = Number(new URL(url).searchParams.get('page') ?? 1);
            const nextPage = page + 1;
            return {
                status: 200,
                body: history.slice((page - 1) * 100, page * 100),
                ...(page * 100 < history.length
                    ? {
                          link: `<${prApiUrl(pr)}/reviews?per_page=100&page=${nextPage}>; rel="next"`,
                      }
                    : {}),
            };
        }
        const state =
            pr.review_status === 'approved'
                ? 'APPROVED'
                : pr.review_status === 'changes-requested'
                  ? 'CHANGES_REQUESTED'
                  : 'COMMENTED';
        return { status: 200, body: [{ user: { id: 1 }, state }] };
    }

    if (url.endsWith('/status')) {
        return {
            status: 200,
            body: { state: 'pending', total_count: 0, statuses: [] },
        };
    }

    if (url.includes('/check-runs')) {
        if (pr.ci_status === 'unknown')
            return { status: 403, body: { message: 'CI unavailable' } };
        if (pr.ci_status === 'no-ci')
            return { status: 200, body: { total_count: 0, check_runs: [] } };
        const check =
            pr.ci_status === 'passing'
                ? { status: 'completed', conclusion: 'success' }
                : pr.ci_status === 'failing'
                  ? { status: 'completed', conclusion: 'failure' }
                  : { status: 'in_progress', conclusion: null };
        return {
            status: 200,
            body: { total_count: 1, check_runs: [{ id: 1, ...check }] },
        };
    }

    if (url === prApiUrl(pr)) {
        const detailStatus = scenario.detailStatusByPrId?.[pr.id];
        if (detailStatus) {
            return {
                status: detailStatus,
                body: { message: 'Controlled PR detail failure' },
            };
        }
        return {
            status: 200,
            etag: scenario.detailEtag,
            body: {
                ...pr,
                user: pr.author,
                base: {
                    repo: {
                        name: pr.repository.name,
                        full_name: fixtureRepository(pr),
                        url: `https://api.github.com/repos/${fixtureRepository(pr)}`,
                    },
                },
                head: { sha: `fixed-sha-${pr.id}` },
            },
        };
    }

    return { status: 404, body: { message: 'Fixture not found' } };
}

export async function installGitHubApiMock(
    initial: GitHubScenario = { pullRequests: POPULATED_PRS }
): Promise<GitHubMock> {
    let scenario = initial;
    const requests: string[] = [];
    const detailRequests: GitHubMock['detailRequests'] = [];
    let pausedUserRequest:
        | {
              reached: ReturnType<typeof deferred>;
              release: ReturnType<typeof deferred>;
          }
        | undefined;
    let activePausedUserRequest: ReturnType<typeof deferred> | undefined;
    const target = await getBrowser().waitForTarget(
        (candidate) =>
            candidate.type() === 'service_worker' &&
            candidate
                .url()
                .startsWith(`chrome-extension://${getExtensionId()}/`),
        { timeout: 10000 }
    );
    const session: CDPSession = await target.createCDPSession();

    await session.send('Fetch.enable', {
        patterns: [{ urlPattern: 'https://api.github.com/*' }],
    });

    session.on('Fetch.requestPaused', async (event: PausedRequest) => {
        requests.push(event.request.url);
        let wasPaused = false;
        if (
            event.request.url === 'https://api.github.com/user' &&
            pausedUserRequest
        ) {
            const pause = pausedUserRequest;
            pausedUserRequest = undefined;
            activePausedUserRequest = pause.release;
            wasPaused = true;
            pause.reached.resolve();
            await pause.release.promise;
            activePausedUserRequest = undefined;
        }
        const requested = scenario;
        const barrier = requested.beforeResponse?.(event.request.url);
        if (barrier) {
            wasPaused = true;
            await barrier;
        }
        const response = responseFor(event.request.url, requested);
        const ifNoneMatch =
            Object.entries(event.request.headers).find(
                ([name]) => name.toLowerCase() === 'if-none-match'
            )?.[1] ?? null;
        const responseCode =
            response.etag && ifNoneMatch === response.etag
                ? 304
                : response.status;
        if (response.etag)
            detailRequests.push({ ifNoneMatch, status: responseCode });
        try {
            await session.send('Fetch.fulfillRequest', {
                requestId: event.requestId,
                responseCode,
                responseHeaders: [
                    { name: 'content-type', value: 'application/json' },
                    { name: 'x-oauth-scopes', value: 'repo' },
                    ...(response.link
                        ? [{ name: 'link', value: response.link }]
                        : []),
                    ...(response.etag
                        ? [{ name: 'etag', value: response.etag }]
                        : []),
                ],
                ...(responseCode === 304
                    ? {}
                    : { body: jsonBody(response.body) }),
            });
        } catch (error) {
            // An invalidated refresh can abort while this deterministic request
            // is paused, making the interception ID intentionally obsolete.
            if (!wasPaused) throw error;
        }
    });

    return {
        requests,
        detailRequests,
        setScenario: (next) => {
            scenario = next;
        },
        resetRequests: () => {
            requests.splice(0);
            detailRequests.splice(0);
        },
        pauseNextUserRequest: () => {
            if (pausedUserRequest || activePausedUserRequest) {
                throw new Error('A GitHub user request is already paused');
            }
            const reached = deferred();
            const release = deferred();
            pausedUserRequest = { reached, release };
            return { reached: reached.promise, release: release.resolve };
        },
        close: async () => {
            pausedUserRequest?.release.resolve();
            activePausedUserRequest?.resolve();
            await session.send('Fetch.disable');
            await session.detach();
        },
    };
}

export async function mockTokenValidation(
    page: Page,
    options: {
        status?: number;
        scopes?: string;
        headers?: Record<string, string>;
        body?: unknown;
    } = {}
) {
    const handler = async (request: HTTPRequest) => {
        if (request.url() !== 'https://api.github.com/user') {
            await request.continue();
            return;
        }
        await request.respond({
            status: options.status ?? 200,
            contentType: 'application/json',
            headers: {
                'x-oauth-scopes': options.scopes ?? 'repo',
                ...options.headers,
            },
            body: JSON.stringify(options.body ?? { login: 'fixture-user' }),
        });
    };
    await page.setRequestInterception(true);
    page.on('request', handler);
    return async () => {
        page.off('request', handler);
        await page.setRequestInterception(false);
    };
}

export async function clearExtensionState(page: Page) {
    await page.evaluate(async () => {
        const backgroundReset = await chrome.runtime.sendMessage({
            type: 'TEST_RESET_BACKGROUND_STATE',
        });
        if (backgroundReset !== true) {
            throw new Error(
                'Background state reset refused while a refresh was active'
            );
        }

        const sessionCleared = await chrome.runtime.sendMessage({
            type: 'CLEAR_SESSION',
        });
        if (sessionCleared !== true) {
            throw new Error('Background session reset did not complete');
        }

        const activeNotifications = await chrome.notifications.getAll();
        await Promise.all([
            chrome.storage.local.clear(),
            chrome.storage.session.clear(),
            chrome.alarms.clearAll(),
            ...Object.keys(activeNotifications).map((id) =>
                chrome.notifications.clear(id)
            ),
        ]);
    });
}

export async function openCleanPopup() {
    // Clear the previous remembered session from an inert extension page.
    // Loading the popup first can race its startup refresh against the reset.
    const page = await getBrowser().newPage();
    const origin = `chrome-extension://${getExtensionId()}`;
    await page.goto(`${origin}/manifest.json`);
    await clearExtensionState(page);
    await page.goto(`${origin}/popup.html`, { waitUntil: 'domcontentloaded' });
    await waitForText(page, 'h2', 'GitHub Authentication');
    return page;
}

export async function seedEncryptedState(
    page: Page,
    options: {
        data?: AppData;
        remember?: boolean;
        theme?: ThemePreference;
        hiddenIds?: number[];
        password?: string;
    } = {}
) {
    const data = options.data ?? appData();
    await page.evaluate(
        async ({
            dataToStore,
            hiddenIds,
            password,
            remember,
            theme,
            token,
        }) => {
            const extensionApi =
                (globalThis as typeof globalThis & { browser?: typeof chrome })
                    .browser ?? chrome;
            const salt = new Uint8Array([
                1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
            ]);
            const extension = await extensionApi.management.getSelf();
            const encoded = new TextEncoder().encode(
                `${extension.id}:${password}`
            );
            const material = await crypto.subtle.importKey(
                'raw',
                encoded,
                { name: 'PBKDF2' },
                false,
                ['deriveKey']
            );
            const key = await crypto.subtle.deriveKey(
                {
                    name: 'PBKDF2',
                    salt,
                    iterations: 100000,
                    hash: 'SHA-256',
                },
                material,
                { name: 'AES-GCM', length: 256 },
                false,
                ['encrypt', 'decrypt']
            );
            const encrypt = async (value: unknown, ivSeed: number) => {
                const iv = new Uint8Array(12).fill(ivSeed);
                const plaintext = new TextEncoder().encode(
                    typeof value === 'string' ? value : JSON.stringify(value)
                );
                const encrypted = await crypto.subtle.encrypt(
                    { name: 'AES-GCM', iv },
                    key,
                    plaintext
                );
                return {
                    data: Array.from(new Uint8Array(encrypted)),
                    iv: Array.from(iv),
                };
            };
            const encryptedToken = await encrypt(token, 1);
            const testVector = await encrypt('PR_TRACKER_VALID', 2);
            const encryptedData = await encrypt(dataToStore, 3);
            const encryptedHidden = await encrypt(hiddenIds, 4);

            await extensionApi.storage.local.set({
                prtracker_salt: Array.from(salt),
                encryptedGithubToken: encryptedToken.data,
                prtracker_iv: encryptedToken.iv,
                encryptionTestVector: testVector,
                encryptedAppData: encryptedData.data,
                appDataIv: encryptedData.iv,
                encryptedHiddenPrIds: encryptedHidden.data,
                hiddenPrIdsIv: encryptedHidden.iv,
                'theme-preference': theme,
            });
            await extensionApi.runtime.sendMessage({
                type: 'SET_PASSWORD',
                password,
                remember,
            });
        },
        {
            dataToStore: data,
            hiddenIds: options.hiddenIds ?? [],
            password: options.password ?? TEST_PASSWORD,
            remember: options.remember ?? true,
            theme: options.theme ?? 'auto',
            token: TEST_TOKEN,
        }
    );
}

export async function openSeededPopup(
    mock: GitHubMock,
    options: Parameters<typeof seedEncryptedState>[1] = {}
) {
    mock.setScenario({
        pullRequests: options.data?.pullRequests ?? POPULATED_PRS,
    });
    const page = await openCleanPopup();
    await seedEncryptedState(page, options);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForDashboard(page);
    const expectedPrs = options.data?.pullRequests ?? POPULATED_PRS;
    if (expectedPrs.length > 0) {
        await waitForText(page, 'li', expectedPrs[0].title);
        await page.waitForFunction(
            (count) => document.querySelectorAll('li').length === count,
            {},
            expectedPrs.length
        );
    }
    return page;
}

export async function waitForText(
    page: Page,
    selector: string,
    expected: string,
    timeout = 10000
) {
    await page.waitForFunction(
        (candidate, text) =>
            Array.from(document.querySelectorAll(candidate)).some((element) =>
                element.textContent?.includes(text)
            ),
        { timeout },
        selector,
        expected
    );
}

export async function waitForDashboard(page: Page) {
    await waitForText(page, 'h1', 'PR Tracker');
    await page.waitForSelector(
        '.popup-header:not([inert]) [aria-label="Refresh Pull Requests"]:not([aria-busy="true"])'
    );
}

export async function readAppData(page: Page): Promise<AppData> {
    return page.evaluate(async (password) => {
        const extensionApi =
            (globalThis as typeof globalThis & { browser?: typeof chrome })
                .browser ?? chrome;
        const stored = await extensionApi.storage.local.get([
            'prtracker_salt',
            'encryptedAppData',
            'appDataIv',
        ]);
        const extension = await extensionApi.management.getSelf();
        const material = await crypto.subtle.importKey(
            'raw',
            new TextEncoder().encode(`${extension.id}:${password}`),
            { name: 'PBKDF2' },
            false,
            ['deriveKey']
        );
        const key = await crypto.subtle.deriveKey(
            {
                name: 'PBKDF2',
                salt: new Uint8Array(stored.prtracker_salt),
                iterations: 100000,
                hash: 'SHA-256',
            },
            material,
            { name: 'AES-GCM', length: 256 },
            false,
            ['decrypt']
        );
        const decrypted = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: new Uint8Array(stored.appDataIv) },
            key,
            new Uint8Array(stored.encryptedAppData)
        );
        return JSON.parse(new TextDecoder().decode(decrypted));
    }, TEST_PASSWORD);
}

export async function writeAppData(page: Page, data: AppData): Promise<void> {
    await page.evaluate(
        async ({ dataToStore, password }) => {
            const extensionApi =
                (globalThis as typeof globalThis & { browser?: typeof chrome })
                    .browser ?? chrome;
            const stored =
                await extensionApi.storage.local.get('prtracker_salt');
            const extension = await extensionApi.management.getSelf();
            const material = await crypto.subtle.importKey(
                'raw',
                new TextEncoder().encode(`${extension.id}:${password}`),
                { name: 'PBKDF2' },
                false,
                ['deriveKey']
            );
            const key = await crypto.subtle.deriveKey(
                {
                    name: 'PBKDF2',
                    salt: new Uint8Array(stored.prtracker_salt),
                    iterations: 100000,
                    hash: 'SHA-256',
                },
                material,
                { name: 'AES-GCM', length: 256 },
                false,
                ['encrypt']
            );
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const plaintext = new TextEncoder().encode(
                JSON.stringify(dataToStore)
            );
            const encrypted = await crypto.subtle.encrypt(
                { name: 'AES-GCM', iv },
                key,
                plaintext
            );

            await extensionApi.storage.local.set({
                encryptedAppData: Array.from(new Uint8Array(encrypted)),
                appDataIv: Array.from(iv),
            });
        },
        { dataToStore: data, password: TEST_PASSWORD }
    );
}

export async function resetManualRefreshThrottle() {
    const target = await getBrowser().waitForTarget(
        (candidate) =>
            candidate.type() === 'service_worker' &&
            candidate
                .url()
                .startsWith(`chrome-extension://${getExtensionId()}/`)
    );
    const worker = await target.worker();
    await worker?.evaluate(() => {
        (
            globalThis as typeof globalThis & { _prTrackerLastManual?: number }
        )._prTrackerLastManual = 0;
    });
}

export const deterministicAppData = (prs = POPULATED_PRS) => ({
    ...appData(prs),
    lastUpdated: FIXED_UPDATED_AT,
});
