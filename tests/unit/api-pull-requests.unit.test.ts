import browser from 'webextension-polyfill';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    fetchPullRequests,
    type PullRequestFetchResult,
} from '../../src/background/api';
import {
    TOKEN,
    USER,
    createNotificationMock,
    installFetch,
    jsonResponse,
    prDetail,
    prUrl,
    queryFromSearchUrl,
    searchItem,
    searchResponse,
} from './api-test-helpers';

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {
            sendMessage: vi.fn(),
        },
    },
}));

const isSearchUrl = (url: string) =>
    url.startsWith('https://api.github.com/search/issues?');

const prNumberFromUrl = (url: string): number => {
    const match = url.match(/pulls\/(\d+)/);
    if (!match) throw new Error(`Unexpected PR URL: ${url}`);
    return Number(match[1]);
};

const successfulSupportingResponse = (url: string): Response => {
    if (url.endsWith('/reviews?per_page=100')) return jsonResponse([]);
    if (url.includes('/check-runs')) {
        return jsonResponse({
            total_count: 1,
            check_runs: [
                {
                    id: 1,
                    status: 'completed',
                    conclusion: 'success',
                },
            ],
        });
    }
    return jsonResponse(prDetail(prNumberFromUrl(url)));
};

const expectSuccessfulPullRequests = (result: PullRequestFetchResult) => {
    expect(result.status).toBe('success');
    if (result.status !== 'success') {
        throw new Error('Expected a successful pull-request search');
    }
    return result.pullRequests;
};

describe('fetchPullRequests search and transformation behavior', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('combines default authored and review-requested searches and deduplicates IDs', async () => {
        const searchUrls: string[] = [];
        const requestedUrls: string[] = [];
        const createNotification = createNotificationMock();

        installFetch((url, init) => {
            requestedUrls.push(url);
            if (isSearchUrl(url)) {
                searchUrls.push(url);
                expect(init?.headers).toEqual({
                    Authorization: `token ${TOKEN}`,
                    Accept: 'application/vnd.github.v3+json',
                });
                const query = queryFromSearchUrl(url);
                if (query.includes('author:')) {
                    return searchResponse([searchItem(1)]);
                }
                return searchResponse([searchItem(1), searchItem(2)]);
            }
            if (url.endsWith('/reviews?per_page=100')) {
                const number = prNumberFromUrl(url);
                return jsonResponse(
                    number === 1
                        ? [{ user: { id: 10 }, state: 'APPROVED' }]
                        : [
                              {
                                  user: { id: 11 },
                                  state: 'CHANGES_REQUESTED',
                              },
                          ]
                );
            }
            if (url.includes('/check-runs')) {
                return jsonResponse({
                    total_count: 1,
                    check_runs: [
                        {
                            id: 1,
                            status: 'completed',
                            conclusion: 'success',
                        },
                    ],
                });
            }
            return jsonResponse(prDetail(prNumberFromUrl(url)));
        });

        const result = expectSuccessfulPullRequests(
            await fetchPullRequests(TOKEN, USER, undefined, createNotification)
        );

        expect(searchUrls.map(queryFromSearchUrl)).toEqual([
            'is:open is:pr author:octo-user archived:false',
            'is:open is:pr review-requested:octo-user archived:false',
            'is:open is:pr reviewed-by:octo-user archived:false',
        ]);
        expect(
            searchUrls.every(
                (url) => new URL(url).searchParams.get('per_page') === '100'
            )
        ).toBe(true);
        expect(
            searchUrls.every(
                (url) => new URL(url).searchParams.get('page') === '1'
            )
        ).toBe(true);
        expect(result).toHaveLength(2);
        expect(result.map((pr) => pr.id)).toEqual([1, 2]);
        expect(result[0]).toEqual({
            id: 1,
            title: 'PR 1',
            html_url: 'https://github.com/acme/repo-1/pull/1',
            repository: { name: 'repo-1' },
            state: 'open',
            draft: false,
            created_at: '2025-01-02T03:04:05.000Z',
            requested_reviewers: [
                {
                    login: 'reviewer',
                    avatar_url: 'https://avatars.example/reviewer.png',
                },
            ],
            discoverySources: ['authored', 'review-requested', 'reviewed'],
            review_status: 'approved',
            ci_status: 'passing',
            author: {
                login: 'author',
                avatar_url: 'https://avatars.example/author.png',
            },
        });
        expect(result[1].review_status).toBe('changes-requested');
        expect(createNotification).not.toHaveBeenCalled();
        for (const number of [1, 2]) {
            expect(
                requestedUrls.filter((url) => url === prUrl(number))
            ).toHaveLength(1);
            expect(
                requestedUrls.filter(
                    (url) => url === `${prUrl(number)}/reviews?per_page=100`
                )
            ).toHaveLength(1);
            expect(
                requestedUrls.filter((url) =>
                    url.includes(
                        `/repo-${number}/commits/sha-${number}/check-runs`
                    )
                )
            ).toHaveLength(1);
        }
    });

    it.each(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED'])(
        'discovers historical %s reviews through reviewed-by across later commits',
        async (state) => {
            const urls: string[] = [];
            let headVersion = 0;
            installFetch((url) => {
                urls.push(url);
                if (isSearchUrl(url))
                    return searchResponse(
                        queryFromSearchUrl(url).includes('reviewed-by:')
                            ? [searchItem(1)]
                            : []
                    );
                if (url === prUrl(1))
                    return jsonResponse(
                        prDetail(1, {
                            head: { sha: `subsequent-commit-${headVersion++}` },
                        })
                    );
                if (url.endsWith('/reviews?per_page=100'))
                    return jsonResponse([
                        { user: { id: 1 }, state },
                        { user: { id: 2 }, state: 'APPROVED' },
                    ]);
                return successfulSupportingResponse(url);
            });
            for (let refresh = 0; refresh < 2; refresh++) {
                const prs = expectSuccessfulPullRequests(
                    await fetchPullRequests(
                        TOKEN,
                        USER,
                        undefined,
                        createNotificationMock()
                    )
                );
                expect(prs).toHaveLength(1);
                expect(prs[0].discoverySources).toEqual(['reviewed']);
            }
            expect(urls.filter((url) => url === prUrl(1))).toHaveLength(2);
        }
    );

    it('keeps an outstanding request when another reviewer requests changes', async () => {
        installFetch((url) => {
            if (isSearchUrl(url))
                return searchResponse(
                    queryFromSearchUrl(url).includes('review-requested:')
                        ? [searchItem(1)]
                        : []
                );
            if (url.endsWith('/reviews?per_page=100'))
                return jsonResponse([
                    { user: { id: 2 }, state: 'CHANGES_REQUESTED' },
                ]);
            if (url === prUrl(1))
                return jsonResponse(
                    prDetail(1, {
                        requested_reviewers: [
                            USER,
                            { login: 'other', avatar_url: 'data:,' },
                        ],
                    })
                );
            return successfulSupportingResponse(url);
        });
        const prs = expectSuccessfulPullRequests(
            await fetchPullRequests(
                TOKEN,
                USER,
                undefined,
                createNotificationMock()
            )
        );
        expect(prs[0].discoverySources).toEqual(['review-requested']);
        expect(prs[0].review_status).toBe('changes-requested');
    });

    it.each([true, false])(
        'excludes closed canonical details even when search indexing lags (merged=%s)',
        async (merged) => {
            installFetch((url) => {
                if (isSearchUrl(url))
                    return searchResponse(
                        queryFromSearchUrl(url).includes('reviewed-by:')
                            ? [searchItem(1)]
                            : []
                    );
                if (url === prUrl(1))
                    return jsonResponse(
                        prDetail(1, { state: 'closed', merged })
                    );
                return successfulSupportingResponse(url);
            });
            expect(
                expectSuccessfulPullRequests(
                    await fetchPullRequests(
                        TOKEN,
                        USER,
                        undefined,
                        createNotificationMock()
                    )
                )
            ).toEqual([]);
            // Explicit custom searches still return closed PRs as before.
            expect(
                expectSuccessfulPullRequests(
                    await fetchPullRequests(
                        TOKEN,
                        USER,
                        'is:pr reviewed-by:octo-user',
                        createNotificationMock()
                    )
                )
            ).toHaveLength(1);
        }
    );

    it.each(['success', 'http', 'rate-limit', 'incomplete'])(
        'paginates the required reviewed search and handles page-two %s',
        async (outcome) => {
            const urls: string[] = [];
            installFetch((url) => {
                urls.push(url);
                if (isSearchUrl(url)) {
                    if (!queryFromSearchUrl(url).includes('reviewed-by:'))
                        return searchResponse([]);
                    if (new URL(url).searchParams.get('page') === '1')
                        return searchResponse(
                            Array.from({ length: 100 }, () => searchItem(1)),
                            { total_count: 101 }
                        );
                    if (outcome === 'http') return jsonResponse({}, 503);
                    if (outcome === 'rate-limit')
                        return jsonResponse(
                            { message: 'API rate limit exceeded' },
                            429,
                            { 'retry-after': '60' }
                        );
                    return searchResponse([searchItem(2)], {
                        total_count: 101,
                        incomplete_results: outcome === 'incomplete',
                    });
                }
                return successfulSupportingResponse(url);
            });
            const result = await fetchPullRequests(
                TOKEN,
                USER,
                undefined,
                createNotificationMock()
            );
            if (outcome === 'success') {
                const prs = expectSuccessfulPullRequests(result);
                expect(prs.map((pr) => pr.id)).toEqual([1, 2]);
                expect(
                    prs.every(
                        (pr) => pr.discoverySources?.join() === 'reviewed'
                    )
                ).toBe(true);
                expect(urls.filter((url) => url === prUrl(1))).toHaveLength(1);
            } else {
                expect(result.status).toBe(
                    outcome === 'rate-limit' ? 'interrupted' : 'failure'
                );
                expect(urls.every(isSearchUrl)).toBe(true);
                if (outcome === 'rate-limit')
                    expect(result).toHaveProperty('rateLimit');
            }
        }
    );

    it('uses one URL-encoded custom search instead of the defaults', async () => {
        const customQuery =
            'is:pr is:open org:acme label:"needs review" archived:false';
        const searchUrls: string[] = [];

        installFetch((url) => {
            if (isSearchUrl(url)) {
                searchUrls.push(url);
                return searchResponse([searchItem(3)]);
            }
            return successfulSupportingResponse(url);
        });

        const result = expectSuccessfulPullRequests(
            await fetchPullRequests(
                TOKEN,
                USER,
                customQuery,
                createNotificationMock()
            )
        );

        expect(result.map((pr) => pr.id)).toEqual([3]);
        expect(result[0]).not.toHaveProperty('discoverySources');
        expect(searchUrls).toHaveLength(1);
        expect(searchUrls[0]).toContain(encodeURIComponent(customQuery));
        expect(queryFromSearchUrl(searchUrls[0])).toBe(customQuery);
    });

    it('treats whitespace-only custom input as no custom query', async () => {
        const queries: string[] = [];

        installFetch((url) => {
            if (isSearchUrl(url)) {
                queries.push(queryFromSearchUrl(url));
                return searchResponse([]);
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        await expect(
            fetchPullRequests(TOKEN, USER, '   \t ', createNotificationMock())
        ).resolves.toEqual({ status: 'success', pullRequests: [] });
        expect(queries).toEqual([
            'is:open is:pr author:octo-user archived:false',
            'is:open is:pr review-requested:octo-user archived:false',
            'is:open is:pr reviewed-by:octo-user archived:false',
        ]);
    });

    it('reports a failed custom search without returning an empty success', async () => {
        const createNotification = createNotificationMock();

        installFetch((url) => {
            if (isSearchUrl(url)) {
                return jsonResponse({ message: 'Bad credentials' }, 401);
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        const result = await fetchPullRequests(
            TOKEN,
            USER,
            'is:pr repo:acme/private',
            createNotification
        );

        expect(result).toEqual({ status: 'failure' });
        expect(createNotification).toHaveBeenCalledWith(
            undefined,
            expect.objectContaining({
                title: 'PR Tracker Error',
                message: expect.stringContaining('Authentication failed'),
            }),
            true
        );
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
            type: 'SHOW_ERROR',
            message: expect.stringContaining('Authentication failed'),
        });
    });

    it('propagates rate-limit metadata from a required search failure', async () => {
        const now = new Date('2030-06-07T08:09:10.000Z');
        vi.useFakeTimers();
        vi.setSystemTime(now);
        const reset = now.getTime() + 120_000;

        installFetch((url) => {
            if (isSearchUrl(url)) {
                return jsonResponse(
                    { message: 'API rate limit exceeded' },
                    403,
                    {
                        'x-ratelimit-remaining': '0',
                        'x-ratelimit-reset': String(reset / 1000),
                        'x-ratelimit-resource': 'search',
                    }
                );
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        await expect(
            fetchPullRequests(
                TOKEN,
                USER,
                'is:pr repo:acme/private',
                createNotificationMock()
            )
        ).resolves.toEqual({
            status: 'interrupted',
            rateLimit: {
                classification: 'primary',
                nextAllowedAt: reset,
                deadlineSource: 'reset',
                resource: 'search',
            },
        });
    });

    it('reports a failed default search without returning an empty success', async () => {
        const createNotification = createNotificationMock();

        installFetch((url) => {
            if (isSearchUrl(url)) {
                const query = queryFromSearchUrl(url);
                return query.includes('author:')
                    ? jsonResponse({ message: 'Service unavailable' }, 503)
                    : searchResponse([]);
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        const result = await fetchPullRequests(
            TOKEN,
            USER,
            undefined,
            createNotification
        );

        expect(result).toEqual({ status: 'failure' });
        expect(createNotification).toHaveBeenCalledWith(
            undefined,
            expect.objectContaining({
                title: 'PR Tracker Error',
                message: expect.stringContaining(
                    'GitHub servers are experiencing issues (503)'
                ),
            }),
            false
        );
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
            type: 'SHOW_ERROR',
            message: expect.stringContaining(
                'GitHub servers are experiencing issues (503)'
            ),
        });
    });

    const issue = {
        id: 101,
        number: 7,
        url: 'https://api.github.com/repos/acme/repo/issues/7',
        html_url: 'https://github.com/acme/repo/issues/7',
    };

    it.each([
        { items: [issue], ids: [] },
        { items: [issue, searchItem(2), searchItem(2)], ids: [2] },
    ])('keeps only PRs in a complete search %#', async ({ items, ids }) => {
        const notify = createNotificationMock();
        const fetch = installFetch((url) =>
            isSearchUrl(url)
                ? jsonResponse({
                      items,
                      total_count: items.length,
                      incomplete_results: false,
                  })
                : successfulSupportingResponse(url)
        );
        const result = await fetchPullRequests(
            TOKEN,
            USER,
            'is:pr abcd',
            notify
        );
        expect(notify).not.toHaveBeenCalled();
        expect(expectSuccessfulPullRequests(result).map((pr) => pr.id)).toEqual(
            ids
        );
        expect(fetch).toHaveBeenCalledTimes(1 + 3 * ids.length);
    });

    it('counts raw issues and duplicates before deciding whether to fetch another page', async () => {
        const fetch = installFetch((url) => {
            if (!isSearchUrl(url)) return successfulSupportingResponse(url);
            const page = Number(new URL(url).searchParams.get('page'));
            const items =
                page === 1
                    ? Array(100).fill(issue)
                    : page === 2
                      ? [...Array(99).fill(issue), searchItem(7)]
                      : [searchItem(7), searchItem(8)];
            return jsonResponse({
                items,
                total_count: 202,
                incomplete_results: false,
            });
        });
        const result = await fetchPullRequests(
            TOKEN,
            USER,
            'is:pr',
            createNotificationMock()
        );
        expect(expectSuccessfulPullRequests(result).map((pr) => pr.id)).toEqual(
            [7, 8]
        );
        expect(fetch).toHaveBeenCalledTimes(9);
    });

    it.each([
        null,
        {},
        { id: 12 },
        { ...issue, html_url: 'https://github.com/acme/repo/pull/7' },
        { ...issue, number: 13 },
        { ...issue, id: -1 },
        { ...issue, pull_request: null },
        { ...issue, pull_request: {} },
        { ...issue, pull_request: { url: '' } },
        {
            pull_request: {
                url: 'https://example.org/repos/acme/repo/pulls/1',
            },
        },
    ])('rejects ambiguous search item %# before enrichment', async (item) => {
        const fetch = installFetch((url) =>
            isSearchUrl(url)
                ? jsonResponse({
                      items: [searchItem(1), item],
                      total_count: 2,
                      incomplete_results: false,
                  })
                : successfulSupportingResponse(url)
        );
        expect(
            await fetchPullRequests(
                TOKEN,
                USER,
                'is:pr',
                createNotificationMock()
            )
        ).toEqual({ status: 'failure' });
        expect(fetch).toHaveBeenCalledOnce();
    });

    it.each(['is:pr', undefined])(
        'scopes 422 feedback to custom search %s',
        async (query) => {
            installFetch(() =>
                jsonResponse(
                    {
                        message: 'Validation Failed',
                        errors: [{ message: 'private-details' }],
                    },
                    422
                )
            );
            const notify = createNotificationMock();
            expect(await fetchPullRequests(TOKEN, USER, query, notify)).toEqual(
                { status: 'failure' }
            );
            if (query) expect(notify).not.toHaveBeenCalled();
            expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
                type: 'SHOW_ERROR',
                message: query
                    ? expect.stringContaining('Check your query')
                    : expect.stringContaining('422'),
            });
            expect(
                JSON.stringify(
                    vi.mocked(browser.runtime.sendMessage).mock.calls
                )
            ).not.toContain('private-details');
        }
    );

    it('reports a custom-search network failure', async () => {
        const createNotification = createNotificationMock();

        installFetch(() =>
            Promise.reject(new TypeError('network unavailable'))
        );

        await expect(
            fetchPullRequests(TOKEN, USER, 'is:pr org:acme', createNotification)
        ).resolves.toEqual({ status: 'failure' });
        expect(createNotification).toHaveBeenCalledTimes(1);
    });

    it('rejects a search payload without an items collection', async () => {
        const createNotification = createNotificationMock();

        installFetch((url) => {
            if (isSearchUrl(url)) {
                return jsonResponse({
                    total_count: 0,
                    incomplete_results: false,
                });
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        await expect(
            fetchPullRequests(TOKEN, USER, 'is:pr org:acme', createNotification)
        ).resolves.toEqual({ status: 'failure' });
        expect(createNotification).toHaveBeenCalledTimes(1);
    });

    it('maps field fallbacks and all repository-name resolution paths', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2030-06-07T08:09:10.000Z'));

        const details = new Map<number, Record<string, unknown>>([
            [
                10,
                prDetail(10, {
                    title: undefined,
                    state: undefined,
                    draft: undefined,
                    created_at: undefined,
                    requested_reviewers: undefined,
                    user: undefined,
                }),
            ],
            [
                11,
                prDetail(11, {
                    base: undefined,
                    repository: { name: 'repository-field-name' },
                }),
            ],
            [
                12,
                prDetail(12, {
                    base: undefined,
                    repository: undefined,
                    html_url:
                        'https://github.com/fallback-owner/url-derived-repo/pull/12',
                }),
            ],
        ]);

        installFetch((url) => {
            if (isSearchUrl(url)) {
                return searchResponse([
                    searchItem(10),
                    searchItem(11),
                    searchItem(12),
                ]);
            }
            if (url.endsWith('/reviews?per_page=100')) return jsonResponse([]);
            if (url.includes('/check-runs')) {
                return jsonResponse({ check_runs: [] }, 500);
            }
            const detail = details.get(prNumberFromUrl(url));
            if (!detail) throw new Error(`Unexpected URL: ${url}`);
            return jsonResponse(detail);
        });

        const result = expectSuccessfulPullRequests(
            await fetchPullRequests(
                TOKEN,
                USER,
                'is:pr org:acme',
                createNotificationMock()
            )
        );

        expect(result.map((pr) => pr.repository.name)).toEqual([
            'repo-10',
            'repository-field-name',
            'url-derived-repo',
        ]);
        expect(result[0]).toMatchObject({
            title: 'Untitled PR',
            state: 'open',
            draft: false,
            created_at: '2030-06-07T08:09:10.000Z',
            requested_reviewers: [],
            review_status: 'pending',
        });
        expect(result[0].author).toBeUndefined();
    });

    it('rejects a refresh containing missing or unusable required PR identity data', async () => {
        const malformedUrl = 'not-a-valid-pr-url';
        const incompleteUrl = prUrl(21);
        const createNotification = createNotificationMock();

        installFetch((url) => {
            if (isSearchUrl(url)) {
                return jsonResponse({
                    total_count: 5,
                    incomplete_results: false,
                    items: [
                        { id: 18 },
                        { id: 19, pull_request: {} },
                        { id: 20, pull_request: { url: malformedUrl } },
                        { id: 21, pull_request: { url: incompleteUrl } },
                        searchItem(22),
                    ],
                });
            }
            if (url === malformedUrl) {
                throw new TypeError('Malformed URL');
            }
            if (url.startsWith(incompleteUrl)) {
                if (url.endsWith('/reviews?per_page=100'))
                    return jsonResponse([]);
                return jsonResponse({ id: 21, head: { sha: 'sha-21' } });
            }
            return successfulSupportingResponse(url);
        });

        await expect(
            fetchPullRequests(TOKEN, USER, 'is:pr org:acme', createNotification)
        ).resolves.toEqual({ status: 'failure' });
        expect(createNotification).toHaveBeenCalledTimes(1);
    });

    it.each([
        {
            label: '404 response',
            response: () => jsonResponse({ message: 'Not Found' }, 404),
        },
        {
            label: '500 response',
            response: () => jsonResponse({ message: 'Server failure' }, 500),
        },
        {
            label: 'invalid JSON',
            response: () =>
                new Response('{not-json', {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                }),
        },
        {
            label: 'malformed payload',
            response: () => jsonResponse({ id: 40 }),
        },
    ])('rejects a required detail $label', async ({ response }) => {
        const createNotification = createNotificationMock();

        installFetch((url) => {
            if (isSearchUrl(url)) {
                return searchResponse([searchItem(40)]);
            }
            if (url.endsWith('/reviews?per_page=100')) return jsonResponse([]);
            if (url === prUrl(40)) return response();
            return jsonResponse({ check_runs: [] }, 500);
        });

        await expect(
            fetchPullRequests(TOKEN, USER, 'is:pr org:acme', createNotification)
        ).resolves.toEqual({ status: 'failure' });
        expect(createNotification).toHaveBeenCalledTimes(1);
    });

    it('rejects a required detail network failure', async () => {
        const createNotification = createNotificationMock();

        installFetch((url) => {
            if (isSearchUrl(url)) {
                return searchResponse([searchItem(41)]);
            }
            if (url.endsWith('/reviews?per_page=100')) return jsonResponse([]);
            if (url === prUrl(41)) {
                return Promise.reject(new TypeError('network unavailable'));
            }
            return jsonResponse({ check_runs: [] }, 500);
        });

        await expect(
            fetchPullRequests(TOKEN, USER, 'is:pr org:acme', createNotification)
        ).resolves.toEqual({ status: 'failure' });
        expect(createNotification).toHaveBeenCalledTimes(1);
    });

    it('propagates a required detail rate limit when another detail also fails', async () => {
        const now = new Date('2030-06-07T08:09:10.000Z');
        vi.useFakeTimers();
        vi.setSystemTime(now);

        installFetch((url) => {
            if (isSearchUrl(url)) {
                return searchResponse([searchItem(42), searchItem(43)]);
            }
            if (url === prUrl(42)) {
                return jsonResponse({ message: 'Service unavailable' }, 500);
            }
            if (url === prUrl(43)) {
                return jsonResponse(
                    { message: 'You have exceeded a secondary rate limit.' },
                    429,
                    {
                        'retry-after': '90',
                        'x-ratelimit-resource': 'core',
                    }
                );
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        await expect(
            fetchPullRequests(
                TOKEN,
                USER,
                'is:pr org:acme',
                createNotificationMock()
            )
        ).resolves.toEqual({
            status: 'interrupted',
            rateLimit: {
                classification: 'secondary',
                nextAllowedAt: now.getTime() + 90_000,
                deadlineSource: 'retry-after',
                resource: 'core',
            },
        });
    });

    it('rejects the complete refresh when one of multiple required detail requests fails', async () => {
        const createNotification = createNotificationMock();
        const requestedUrls: string[] = [];

        installFetch((url) => {
            requestedUrls.push(url);
            if (isSearchUrl(url)) {
                return searchResponse([searchItem(30), searchItem(31)]);
            }
            if (url === prUrl(30)) {
                return jsonResponse({ message: 'Service unavailable' }, 503);
            }
            return successfulSupportingResponse(url);
        });

        await expect(
            fetchPullRequests(TOKEN, USER, 'is:pr org:acme', createNotification)
        ).resolves.toEqual({ status: 'failure' });
        expect(createNotification).toHaveBeenCalledTimes(1);
        expect(createNotification).toHaveBeenCalledWith(
            undefined,
            expect.objectContaining({
                title: 'PR Tracker Error',
                message: expect.stringContaining(
                    'could not be refreshed completely'
                ),
            }),
            false
        );
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
            type: 'SHOW_ERROR',
            message: expect.stringContaining(
                'could not be refreshed completely'
            ),
        });
        expect(requestedUrls.filter((url) => url === prUrl(30))).toHaveLength(
            1
        );
        expect(requestedUrls).not.toContain(
            `${prUrl(30)}/reviews?per_page=100`
        );
        expect(
            requestedUrls.some((url) => url.includes('/repo-30/commits/'))
        ).toBe(false);
    });

    it('reports an interruption with cooldown when a detail 503 accompanies a review 429', async () => {
        installFetch((url) => {
            if (isSearchUrl(url)) {
                return searchResponse([searchItem(50), searchItem(51)]);
            }
            if (url === prUrl(50)) return jsonResponse(prDetail(50));
            if (url === `${prUrl(50)}/reviews?per_page=100`) {
                return jsonResponse({ message: 'secondary rate limit' }, 429, {
                    'retry-after': '60',
                });
            }
            if (
                url.includes('/repo-50/commits/') &&
                new URL(url).pathname.endsWith('/check-runs')
            ) {
                return jsonResponse({
                    total_count: 1,
                    check_runs: [
                        { id: 1, status: 'completed', conclusion: 'success' },
                    ],
                });
            }
            if (url === prUrl(51)) {
                return jsonResponse({ message: 'Service unavailable' }, 503);
            }
            throw new Error(`Unexpected URL: ${url}`);
        });

        await expect(
            fetchPullRequests(
                TOKEN,
                USER,
                'is:pr org:acme',
                createNotificationMock()
            )
        ).resolves.toEqual({
            status: 'interrupted',
            rateLimit: {
                classification: 'secondary',
                deadlineSource: 'retry-after',
                nextAllowedAt: expect.any(Number),
            },
        });
    });
});
