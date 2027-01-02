// Opt-in measurements with simulated network latency, outside the CI E2E suite.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { appData, progressivePRs } from './e2e/fixtures.js';
import { getBrowser } from './e2e/setup.js';
import {
    installGitHubApiMock,
    openCleanPopup,
    seedEncryptedState,
    type GitHubMock,
} from './e2e/harness.js';

type BenchmarkWindow = typeof window & { metrics: Record<string, number> };

const latency = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));
let github: GitHubMock;
beforeAll(async () => {
    github = await installGitHubApiMock();
    console.log('Benchmark browser', await getBrowser().version());
});
afterAll(() => github.close());

const cases = [
    ...[20, 40, 40, 40, 40, 40, 100, 250].map((count) => ({
        count,
        mode: 'custom',
    })),
    ...['default', 'first', 'last', 'first four'].map((mode) => ({
        count: 40,
        mode,
    })),
];

it.each(cases)(
    'measures $count PRs ($mode)',
    async ({ count, mode }) => {
        const page = await openCleanPopup();
        try {
            const prs = progressivePRs(count);
            const data = appData([]);
            if (mode === 'default') {
                const sources = [
                    'authored',
                    'review-requested',
                    'reviewed',
                ] as const;
                prs.forEach((pr, index) => {
                    pr.discoverySources = [sources[index % 3]];
                });
            } else {
                data.preferences!.customQuery = 'is:pr org:acme';
                if (count > 100) data.preferences!.largeSearchAccepted = true;
            }
            const held =
                mode === 'first four'
                    ? prs.slice(0, 4)
                    : mode === 'first'
                      ? prs.slice(0, 1)
                      : mode === 'last'
                        ? prs.slice(-1)
                        : [];
            github.setScenario({
                pullRequests: prs,
                detailEtag: '"fixture"',
                beforeResponse: (url) =>
                    latency(
                        held.some((pr) =>
                            url.includes(`/fixed-sha-${pr.id}/check-runs`)
                        )
                            ? 700
                            : 100
                    ),
            });
            await seedEncryptedState(page, { data });
            github.resetRequests();
            await page.evaluateOnNewDocument((count) => {
                const metrics = {
                    first: 0,
                    complete: 0,
                    appWrites: 0,
                    cacheWrites: 0,
                    messages: 0,
                    batches: 0,
                    cards: 0,
                    updates: 0,
                };
                Object.assign(window, { metrics });
                chrome.storage.onChanged.addListener((changes) => {
                    if (changes.encryptedAppData) metrics.appWrites++;
                    if (changes.encryptedDetailCache) metrics.cacheWrites++;
                });
                const connect = chrome.runtime.connect.bind(chrome.runtime);
                chrome.runtime.connect = (
                    target?: string | chrome.runtime.ConnectInfo,
                    options?: chrome.runtime.ConnectInfo
                ) => {
                    const port =
                        typeof target === 'object'
                            ? connect(target)
                            : connect(target, options);
                    port.onMessage.addListener((message) => {
                        metrics.messages++;
                        if (message.type === 'cards') {
                            metrics.batches++;
                            metrics.cards += message.cards.length;
                        }
                    });
                    return port;
                };
                const links = document.getElementsByClassName('pr-card-link');
                let last = 0;
                function frame() {
                    if (links.length !== last) {
                        metrics.updates++;
                        last = links.length;
                    }
                    const first = links[0];
                    if (
                        !metrics.first &&
                        first instanceof HTMLAnchorElement &&
                        first.href &&
                        first.target === '_blank' &&
                        !first.closest('[inert]') &&
                        first.checkVisibility({
                            opacityProperty: true,
                            visibilityProperty: true,
                        }) &&
                        first.getBoundingClientRect().top < innerHeight
                    ) {
                        metrics.first = Math.round(performance.now());
                    }
                    if (
                        metrics.first &&
                        last === count &&
                        document.querySelector(
                            '.popup-header:not([inert]) [aria-label="Refresh Pull Requests"]:not([aria-busy="true"])'
                        )
                    )
                        metrics.complete = Math.round(performance.now());
                    else requestAnimationFrame(frame);
                }
                requestAnimationFrame(frame);
            }, count);
            await page.reload({ waitUntil: 'domcontentloaded' });
            await page.waitForFunction(
                () => (window as BenchmarkWindow).metrics?.complete
            );
            const metrics = await page.evaluate(
                () => (window as BenchmarkWindow).metrics
            );
            const { ScriptDuration, JSHeapUsedSize } = await page.metrics();
            console.log(
                'PREVIEW_MEASUREMENT',
                JSON.stringify({
                    mode,
                    count,
                    ...metrics,
                    requests: github.requests.length,
                    scriptMs: Math.round(ScriptDuration! * 1000),
                    heapMiB: Math.round(JSHeapUsedSize! / (1024 * 1024)),
                })
            );
            expect(github.requests).toHaveLength(
                1 +
                    (mode === 'default' ? 3 : Math.ceil(count / 100)) +
                    3 * count
            );
            expect(metrics.appWrites).toBe(1);
            expect(metrics.cacheWrites).toBe(1);
        } finally {
            await page.evaluate(() =>
                chrome.runtime.sendMessage({ type: 'CLEAR_SESSION' })
            );
            await page.close();
        }
    },
    60000
);
