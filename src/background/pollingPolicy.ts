import { z } from 'zod';
import type { AppData, PullRequest } from '../types';

export const POLL_MINUTES = 5;
export const POLL_MS = POLL_MINUTES * 60_000;
const MAX_QUIET_CHECKS = 3;
const ALARM_TOLERANCE_MS = 5000;

const scheduleSchema = z.object({
    anchor: z.number().int().positive(),
    checkedAt: z.number().int().positive(),
    // Earlier builds stored counts up to six. Keep their timing and delivery
    // hint, but cap the count on read. Null marks an unreliable baseline.
    quiet: z
        .number()
        .int()
        .min(0)
        .max(6)
        .transform((count) => Math.min(count, MAX_QUIET_CHECKS))
        .nullable(),
    retryDelivery: z.boolean(),
});

export type PollingSchedule = z.infer<typeof scheduleSchema>;

export function intervalMs(quiet: PollingSchedule['quiet']): number {
    return quiet === MAX_QUIET_CHECKS ? 2 * POLL_MS : POLL_MS;
}

export function readSchedule(value: unknown, now: number) {
    const result = scheduleSchema.safeParse(value);
    if (!result.success) return;
    const { anchor, checkedAt } = result.data;
    if (
        anchor > checkedAt ||
        checkedAt > now ||
        now - checkedAt > intervalMs(MAX_QUIET_CHECKS) + POLL_MS
    )
        return;
    return result.data;
}

// Anchor to the intended tick rather than completion. After a delayed wake
// start from wake-up instead of trying to catch up on the missed ticks.
export function alarmDecision(
    schedule: PollingSchedule | undefined,
    scheduledTime: number,
    now: number,
    lastAttempt = 0
) {
    const tick =
        scheduledTime <= now && now - scheduledTime <= ALARM_TOLERANCE_MS
            ? Math.floor(scheduledTime)
            : now;
    // A failed automatic attempt has no success record. Keep its ordinary
    // in-memory throttle so repeated wake events cannot burst requests.
    const latest = schedule?.checkedAt ?? lastAttempt;
    const due =
        (schedule?.anchor ?? lastAttempt) + intervalMs(schedule?.quiet ?? null);
    if (!latest || latest > now || now + ALARM_TOLERANCE_MS >= due)
        return { action: 'refresh', tick } as const;

    // An off-cycle manual or popup check can put the next due time between
    // two ticks. Align the one repeating alarm only when it would overshoot.
    if (tick + POLL_MS > due + ALARM_TOLERANCE_MS)
        return { action: 'align', when: due } as const;
    return { action: 'skip' } as const;
}

function samePullRequest(a: PullRequest, b: PullRequest): boolean {
    if (
        a.title !== b.title ||
        a.html_url !== b.html_url ||
        a.repository.name !== b.repository.name ||
        a.repository.full_name !== b.repository.full_name ||
        a.state !== b.state ||
        a.draft !== b.draft ||
        a.created_at !== b.created_at ||
        a.updated_at !== b.updated_at ||
        a.review_status !== b.review_status ||
        a.ci_status !== b.ci_status ||
        a.author?.login !== b.author?.login ||
        a.author?.avatar_url !== b.author?.avatar_url ||
        a.requested_reviewers.length !== b.requested_reviewers.length
    )
        return false;

    const sources = a.discoverySources ?? [];
    const other = b.discoverySources ?? [];
    if (
        sources.length !== other.length ||
        !sources.every((source) => other.includes(source))
    )
        return false;
    if (!a.requested_reviewers.length) return true;
    const reviewers = new Map(
        a.requested_reviewers.map(({ login, avatar_url }) => [
            login,
            avatar_url,
        ])
    );
    return b.requested_reviewers.every(
        ({ login, avatar_url }) =>
            reviewers.get(login) === avatar_url && reviewers.delete(login)
    );
}

export function hasActivity(previous: PullRequest[], current: PullRequest[]) {
    if (previous.length !== current.length) return true;
    const byId = new Map(previous.map((pr) => [pr.id, pr]));
    return current.some((pr) => {
        const old = byId.get(pr.id);
        return !old || !samePullRequest(old, pr);
    });
}

export function nextQuietChecks(
    schedule: PollingSchedule | undefined,
    previous: AppData,
    current: PullRequest[],
    trigger: 'scheduled' | 'popup' | 'manual',
    uncertain: boolean
): PollingSchedule['quiet'] {
    if (
        uncertain ||
        current.some(
            (pr) =>
                !pr.review_status ||
                !pr.ci_status ||
                pr.ci_status === 'unknown' ||
                pr.ci_status === 'pending'
        )
    )
        return null;
    if (
        trigger === 'manual' ||
        !current.length ||
        schedule?.quiet == null ||
        previous.snapshotQuery !== undefined ||
        !previous.lastSuccessfulRefreshAt ||
        Date.parse(previous.lastSuccessfulRefreshAt) !== schedule.checkedAt ||
        hasActivity(previous.pullRequests, current)
    )
        return 0;
    return trigger === 'scheduled'
        ? Math.min(MAX_QUIET_CHECKS, schedule.quiet + 1)
        : schedule.quiet;
}
