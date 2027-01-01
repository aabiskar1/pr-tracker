import { describe, expect, it } from 'vitest';
import type { AppData, PullRequest } from '../../src/types';
import {
    alarmDecision,
    hasActivity,
    intervalMs,
    nextQuietChecks,
    readSchedule,
    type PollingSchedule,
} from '../../src/background/pollingPolicy';

const minute = 60_000;
const now = Date.parse('2030-01-02T00:00:00Z');
const time = new Date(now).toISOString();
const schedule: PollingSchedule = {
    anchor: now,
    checkedAt: now,
    quiet: 3,
    retryDelivery: false,
};
const pr: PullRequest = {
    id: 12,
    title: 'Fix tests',
    html_url: 'https://github.com/org/app/pull/12',
    state: 'open',
    draft: false,
    repository: { name: 'app', full_name: 'org/app' },
    created_at: '2029-07-01T00:00:00Z',
    updated_at: '2029-10-10T11:30:20Z',
    requested_reviewers: [
        { login: 'A', avatar_url: 'a' },
        { login: 'B', avatar_url: 'b' },
    ],
    author: { login: 'C', avatar_url: 'c' },
    discoverySources: ['reviewed', 'review-requested'],
    review_status: 'pending',
    ci_status: 'passing',
};
const previous: AppData = {
    pullRequests: [pr],
    lastUpdated: time,
    lastSuccessfulRefreshAt: time,
};
const other = { ...pr, id: 23 };

describe('authoritative PR activity', () => {
    const changes: Partial<PullRequest>[] = [
        { id: 15 },
        { title: 'Renamed' },
        { state: 'closed' },
        { draft: true },
        { html_url: 'https://github.com/org/moved/pull/12' },
        { repository: { ...pr.repository, full_name: 'other/app' } },
        { author: { login: 'D', avatar_url: 'd' } },
        { created_at: time },
        { updated_at: time },
        { review_status: 'approved' },
        { review_status: 'changes-requested' },
        { ci_status: 'failing' },
        { ci_status: 'pending' },
        { ci_status: 'no-ci' },
        { discoverySources: ['reviewed'] },
        { discoverySources: ['authored', 'reviewed'] },
        { requested_reviewers: [] },
        {
            requested_reviewers: [
                pr.requested_reviewers[0]!,
                { login: 'D', avatar_url: 'd' },
            ],
        },
    ];
    it.each(changes)('detects changes in both directions %#', (change) => {
        const changed = { ...pr, ...change };
        expect(hasActivity([pr], [changed])).toBe(true);
        expect(hasActivity([changed], [pr])).toBe(true);
        expect(
            nextQuietChecks(
                schedule,
                previous,
                [changed],
                'scheduled',
                false
            ) ?? 0
        ).toBe(0);
    });

    it('notices additions and removals, including an empty search', () => {
        expect(hasActivity([pr, other], [pr])).toBe(true);
        expect(hasActivity([], [other])).toBe(true);
        expect(hasActivity([other], [])).toBe(true);
        expect(hasActivity([], [])).toBe(false);
    });

    it('ignores order, local preferences, notification state and local timestamps', () => {
        const reordered: PullRequest = {
            ...pr,
            hidden: true,
            requested_reviewers: [...pr.requested_reviewers].reverse(),
            discoverySources: ['review-requested', 'reviewed'],
        };
        const data: AppData = {
            ...previous,
            pullRequests: [reordered, other],
            lastUpdated: '2030-01-02T00:00:01Z',
            preferences: {
                sort: 'oldest',
                notificationsEnabled: false,
                grouping: {
                    mode: 'repository',
                    collapsedRepositories: ['org/app'],
                },
            },
            oldPullRequests: [],
            pendingNotificationPullRequestIds: [12],
        };
        expect(
            nextQuietChecks(
                { ...schedule, quiet: 2 },
                data,
                [other, pr],
                'scheduled',
                false
            )
        ).toBe(3);
    });
});

describe('quiet check policy', () => {
    it('requires a matching trustworthy baseline and saturates at three', () => {
        let quiet = nextQuietChecks(
            undefined,
            previous,
            [pr],
            'scheduled',
            false
        );
        expect(quiet).toBe(0);
        expect(intervalMs(quiet)).toBe(5 * minute);
        for (let count = 1; count <= 12; count++) {
            quiet = nextQuietChecks(
                { ...schedule, quiet },
                previous,
                [pr],
                'scheduled',
                false
            );
            expect(quiet).toBe(Math.min(count, 3));
            expect(intervalMs(quiet)).toBe((count < 3 ? 5 : 10) * minute);
        }
        for (const data of [
            { ...previous, snapshotQuery: null },
            { ...previous, snapshotQuery: 'old' },
            { ...previous, lastSuccessfulRefreshAt: undefined },
            { ...previous, lastSuccessfulRefreshAt: pr.created_at },
        ])
            expect(
                nextQuietChecks(schedule, data, [pr], 'scheduled', false)
            ).toBe(0);
    });

    it('only credits scheduled observations, and resets on manual or popup activity', () => {
        const partial = { ...schedule, quiet: 2 };
        expect(nextQuietChecks(partial, previous, [pr], 'popup', false)).toBe(
            2
        );
        expect(
            nextQuietChecks(partial, previous, [other], 'popup', false)
        ).toBe(0);
        expect(nextQuietChecks(partial, previous, [pr], 'manual', false)).toBe(
            0
        );
        expect(
            nextQuietChecks(
                schedule,
                { ...previous, pullRequests: [] },
                [],
                'scheduled',
                false
            )
        ).toBe(0);
    });

    it.each([
        'passing',
        'failing',
        'no-ci',
        'pending',
        'unknown',
        undefined,
    ] as const)(
        'distinguishes stable pending human review from CI %s',
        (ci_status) => {
            const prs = [{ ...pr, ci_status }];
            const usable =
                ci_status && !['pending', 'unknown'].includes(ci_status);
            const quiet = nextQuietChecks(
                schedule,
                { ...previous, pullRequests: prs },
                prs,
                'scheduled',
                false
            );
            expect(quiet).toBe(usable ? 3 : null);
            expect(intervalMs(quiet)).toBe((usable ? 10 : 5) * minute);
        }
    );

    it('requires a clean baseline after a fallback that looks identical', () => {
        const quiet = nextQuietChecks(
            schedule,
            previous,
            [pr],
            'scheduled',
            true
        );
        expect(quiet).toBeNull();
        expect(
            nextQuietChecks(
                { ...schedule, quiet },
                previous,
                [pr],
                'scheduled',
                false
            )
        ).toBe(0);
    });
});

describe('alarm timing and session metadata', () => {
    it.each([
        null,
        undefined,
        false,
        {},
        { ...schedule, quiet: -1 },
        { ...schedule, quiet: 7 },
        { ...schedule, quiet: 1.2 },
        { ...schedule, retryDelivery: 1 },
        { ...schedule, anchor: now + 1 },
        { ...schedule, checkedAt: now + 1 },
        { ...schedule, checkedAt: NaN },
        { ...schedule, anchor: 0 },
    ])('rejects malformed and future records %#', (value) => {
        expect(readSchedule(value, now)).toBeUndefined();
    });

    it.each([4, 5, 6])(
        'caps a previously stored count of %i without losing the delivery hint',
        (quiet) => {
            const restored = readSchedule(
                { ...schedule, quiet, retryDelivery: true },
                now + 5 * minute
            );
            expect(restored).toEqual({ ...schedule, retryDelivery: true });
            const due = now + 10 * minute;
            expect(alarmDecision(restored, due, due).action).toBe('refresh');
        }
    );

    it('recovers after a backwards jump, overdue wake or stale session data', () => {
        expect(readSchedule(schedule, now + 10 * minute)).toEqual(schedule);
        expect(readSchedule(schedule, now + 60 * minute)).toBeUndefined();
        for (const current of [now - minute, now + 60 * minute]) {
            expect(alarmDecision(schedule, now, current)).toEqual({
                action: 'refresh',
                tick: current,
            });
        }
    });

    it('does not drift by a tick for late completion, timer jitter or a delayed alarm', () => {
        const slow = { ...schedule, checkedAt: now + 50_000 };
        const tick = now + 10 * minute;
        expect(alarmDecision(slow, tick, tick + 2000)).toEqual({
            action: 'refresh',
            tick,
        });
        expect(alarmDecision(slow, tick - 500, tick - 500).action).toBe(
            'refresh'
        );
        expect(
            alarmDecision(slow, tick - 5 * minute, tick - 5 * minute + 1500)
                .action
        ).toBe('skip');
        expect(alarmDecision(undefined, tick, tick).action).toBe('refresh');
    });

    it.each([
        [0, 5],
        [2, 5],
        [3, 10],
    ])(
        'aligns only the last tick before an off-cycle deadline at count %i',
        (quiet, minutes) => {
            const offCycle = {
                ...schedule,
                quiet,
                anchor: now + 2 * minute,
                checkedAt: now + 2 * minute + 500,
            };
            const when = offCycle.anchor + minutes * minute;
            for (let t = 5; t < minutes; t += 5) {
                const tick = now + t * minute;
                expect(alarmDecision(offCycle, tick, tick).action).toBe('skip');
            }
            const last = now + minutes * minute;
            expect(alarmDecision(offCycle, last, last)).toEqual({
                action: 'align',
                when,
            });
            expect(alarmDecision(offCycle, when, when).action).toBe('refresh');
        }
    );
});
