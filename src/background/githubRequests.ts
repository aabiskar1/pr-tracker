import {
    assertRefreshSessionValid,
    type RefreshSessionContext,
} from './refreshSession';
import type { GitHubRateLimitCooldown } from '../utils/githubRateLimit';
import {
    analyzeGitHubHttpError,
    type GitHubApiErrorInfo,
} from '../utils/githubApiError';

type Endpoint = 'user' | 'search' | 'detail' | 'reviews' | 'checks' | 'status';

// One instance per refresh. No URL, credentials or response data in metrics.
export class GitHubRequests {
    readonly counts: Record<Endpoint, number> = {
        user: 0,
        search: 0,
        detail: 0,
        reviews: 0,
        checks: 0,
        status: 0,
    };
    readonly remaining: Partial<Record<'core' | 'search', number>> = {};
    completed = 0;
    unstarted = 0;
    stopped = false;
    // The displayed review/CI summary can mask a failed lookup or a running check.
    needsFollowUp = false;
    limitError?: GitHubApiErrorInfo;
    private pending = new Set<Promise<Response>>();

    cooldown?: GitHubRateLimitCooldown;
    outcome:
        | 'success'
        | 'failure'
        | 'interrupted'
        | 'cancelled'
        | 'suppressed' = 'failure';

    get(
        endpoint: Endpoint,
        url: string,
        token: string,
        session?: RefreshSessionContext,
        etag?: string
    ) {
        assertRefreshSessionValid(session);
        if (this.stopped) return undefined;
        this.counts[endpoint]++;
        const request = this.dispatch(url, {
            signal: session?.signal,
            headers: {
                Authorization: `token ${token}`,
                Accept: 'application/vnd.github.v3+json',
                ...(etag ? { 'If-None-Match': etag } : {}),
            },
        });
        this.pending.add(request);
        return request.finally(() => this.pending.delete(request));
    }

    // Supersession can reject a Promise.all before its siblings finish.
    // Their cooldowns still apply to the next query in the same session.
    async settle() {
        await Promise.allSettled(this.pending);
    }

    private async dispatch(url: string, init: RequestInit) {
        const response = await fetch(url, init);
        const resource = response.headers.get('x-ratelimit-resource');
        const remaining = response.headers.get('x-ratelimit-remaining');
        if (
            (resource === 'core' || resource === 'search') &&
            remaining &&
            /^\d+$/.test(remaining)
        ) {
            this.remaining[resource] = Number(remaining);
        }
        if (!response.ok && response.status !== 304) {
            // Stop on definitive headers even while the response body is pending.
            if (
                response.status === 429 ||
                (response.status === 403 && remaining === '0')
            )
                this.stopped = true;
            const error = await analyzeGitHubHttpError(response);
            if (error.rateLimit) {
                this.stopped = true;
                if (
                    !this.cooldown ||
                    error.rateLimit.nextAllowedAt > this.cooldown.nextAllowedAt
                ) {
                    this.limitError = error;
                    this.cooldown = error.rateLimit;
                }
            }
        }
        return response;
    }
}
