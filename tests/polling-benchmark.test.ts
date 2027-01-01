import { expect, it } from 'vitest';
import {
    alarmDecision,
    nextQuietChecks,
    readSchedule,
    type PollingSchedule,
} from '../src/background/pollingPolicy';
import type { AppData, PullRequest } from '../src/types';

// Deterministic scheduling projections. The REST fixture tests independently
// measure these GET budgets. No browser, live traffic or wall-clock delays.
const sizes = [0, 1, 5, 10, 20, 40, 100, 250, 500, 1000];
const minute = 60_000;
const time = (t: number) => Date.UTC(2030, 0, 1) + t * minute;
const card: PullRequest = {
    id: 1,
    title: 'Fixture',
    html_url: 'https://github.com/org/repo/pull/1',
    repository: { name: 'repo' },
    state: 'open',
    draft: false,
    created_at: new Date(time(0)).toISOString(),
    requested_reviewers: [],
    review_status: 'approved',
    ci_status: 'passing',
};

const scenarios = {
    quietHour: 60,
    quietDay: 480,
    quiet24h: 1440,
    active: 120,
    resumes: 180,
    ciPassing: 120,
    ciFailing: 120,
    firstPR: 120,
    manual: 120,
    popup: 120,
    limited: 120,
    earlyLimits: 120,
    restarts: 480,
    mixed: 480,
    awaitingReview: 480,
    degraded: 120,
};
type Scenario = keyof typeof scenarios;

// One changing PR is sufficient to exercise the policy at any non-zero size.
// Replacement keeps the search size fixed, including at the 1,000-result limit.
function snapshot(s: Scenario, t: number, size: number): AppData {
    const stamp = new Date(time(t)).toISOString();
    const item = { ...card };
    if (s === 'awaitingReview' || s === 'degraded')
        item.review_status = 'pending';
    if (s === 'ciPassing' || s === 'ciFailing')
        item.ci_status =
            t <= 20 ? 'pending' : s === 'ciPassing' ? 'passing' : 'failing';
    if (s === 'resumes' && t > 105) item.id = 2;
    if (s === 'active') item.updated_at = stamp;
    if (s === 'mixed') {
        const latest =
            t <= 90
                ? t
                : t < 180
                  ? 90
                  : t <= 240
                    ? t
                    : t < 330
                      ? 240
                      : Math.min(t, 420);
        item.updated_at = new Date(time(latest)).toISOString();
    }
    const populated = size > 0 || (s === 'firstPR' && t > 60);
    return {
        lastUpdated: stamp,
        lastSuccessfulRefreshAt: stamp,
        pullRequests: populated ? [item] : [],
    };
}

function simulate(s: Scenario, size: number, budget: number, cap: 5 | 10 | 15) {
    const end = scenarios[s];
    // Explicitly unlocked memory-only session for 24h. Other runs have a
    // remembered session and finish before the independent 12h expiry.
    const persisted = s !== 'quiet24h' && cap !== 5;
    let data = snapshot(s, 0, size);
    let schedule: PollingSchedule | undefined = {
        anchor: time(0),
        checkedAt: time(0),
        quiet:
            data.pullRequests[0]?.ci_status === 'pending' || s === 'degraded'
                ? null
                : 0,
        retryDelivery: false,
    };
    let alarms = 0,
        skipped = 0,
        operations = 0,
        requests = 0,
        writes = 0,
        restores = 0;
    let last = 0,
        nextAlarm = 5,
        blockedUntil = 0,
        lastAuto = 0;
    let sum = 0,
        worst = 0,
        recovery: number | undefined;
    let legacyQuiet = 0;
    // Count events in (0, end]. Follow the last interval to its next
    // successful observation only to integrate uniform arrivals up to end.
    for (let t = 1; last < end && t <= end + 30; t++) {
        const counted = t <= end;
        const alarm = t === nextAlarm;
        const manual = s === 'manual' && t === 52;
        const popup = s === 'popup' && (t === 47 || t === 52);
        if (!alarm && !manual && !popup) continue;
        const now = time(t);
        if (alarm) {
            nextAlarm += 5;
            if (counted) alarms++;
            if (s === 'restarts' && persisted) {
                schedule = readSchedule(schedule, now);
                if (counted) restores++;
            }
            // Only the original proposal waits an extra tick after six
            // unchanged checks. The ten-minute run uses the policy directly.
            const decision = alarmDecision(
                cap === 15 && legacyQuiet >= 6 && schedule
                    ? { ...schedule, anchor: schedule.anchor + 5 * minute }
                    : schedule,
                now,
                now
            );
            if (cap !== 5 && decision.action !== 'refresh') {
                if (decision.action === 'align')
                    nextAlarm = (decision.when - time(0)) / minute;
                if (counted) skipped++;
                continue;
            }
        }
        if (popup && t - lastAuto < 5) continue;
        if (t < blockedUntil) {
            if (counted) skipped++;
            continue;
        }
        if (counted) operations++;
        const earlyLimit = s === 'earlyLimits' && t % 30 === 5;
        if (earlyLimit || (s === 'limited' && t >= 60 && t < 85)) {
            // 429 on /user. Repeated early limits prevent a quiet streak.
            if (counted) requests++;
            if (persisted) writes++;
            schedule = undefined;
            legacyQuiet = 0;
            blockedUntil = earlyLimit ? t + 25 : 85;
            continue;
        }

        const result = snapshot(s, t, size);
        const quiet = nextQuietChecks(
            schedule,
            data,
            result.pullRequests,
            manual ? 'manual' : popup ? 'popup' : 'scheduled',
            s === 'degraded'
        );
        if (cap === 15) {
            if (!quiet) legacyQuiet = 0;
            else if (alarm) legacyQuiet++;
        }
        schedule = { anchor: now, checkedAt: now, quiet, retryDelivery: false };
        if (counted) {
            requests += s === 'firstPR' && t > 60 ? 5 : budget;
            if (persisted) {
                writes++;
                if (
                    manual ||
                    popup ||
                    result.pullRequests[0]?.id !== data.pullRequests[0]?.id
                )
                    writes++;
            }
            if (s === 'mixed' && quiet === 0) {
                for (const start of [180, 330])
                    if (last < start && t >= start)
                        recovery = Math.max(recovery ?? 0, t - start);
            }
            if (recovery === undefined && quiet === 0) {
                if (s === 'resumes' && t > 105) recovery = t - 105;
                if (s === 'firstPR' && t > 60) recovery = t - 60;
                if ((s === 'ciFailing' || s === 'ciPassing') && t > 20)
                    recovery = t - 20;
                if (blockedUntil && t >= blockedUntil)
                    recovery = t - blockedUntil;
                if (manual) recovery = 0;
            }
        }
        const length = Math.min(t, end) - last;
        sum += length * (t - last - length / 2);
        worst = Math.max(worst, t - last);
        if (!manual || cap !== 5) lastAuto = t;
        last = t;
        data = result;
    }
    expect(last).toBeGreaterThanOrEqual(end);
    return {
        alarms,
        operations,
        skipped,
        requests,
        restores,
        writes,
        mean: sum / end,
        worst,
        recovery,
    };
}

it('compares fixed polling, the ten-minute cap and the original fifteen-minute proposal', () => {
    const rows = [
        'workload,size,cap,alarms,refreshes,skipped,GETs,saved%,extraReads,restores,writes,meanMin,maxMin,normalAfterMin',
    ];
    for (const s of Object.keys(scenarios) as Scenario[]) {
        for (const size of sizes) {
            const budget = 1 + Math.max(1, Math.ceil(size / 100)) + size * 3;
            if (s === 'firstPR' && size !== 0) continue;
            if (
                size === 0 &&
                [
                    'active',
                    'resumes',
                    'ciPassing',
                    'ciFailing',
                    'mixed',
                    'awaitingReview',
                    'degraded',
                ].includes(s)
            )
                continue;
            const fixed = simulate(s, size, budget, 5);
            for (const cap of [5, 10, 15] as const) {
                const {
                    alarms,
                    operations,
                    skipped,
                    requests,
                    restores,
                    writes,
                    mean,
                    worst,
                    recovery,
                } = simulate(s, size, budget, cap);
                const saving = 100 * (1 - requests / fixed.requests);
                rows.push(
                    [
                        s,
                        size,
                        cap,
                        alarms,
                        operations,
                        skipped,
                        requests,
                        saving.toFixed(2),
                        0,
                        restores,
                        writes,
                        mean.toFixed(2),
                        worst,
                        recovery ?? '-',
                    ].join(',')
                );
                if (s !== 'limited' && s !== 'earlyLimits')
                    expect(worst).toBeLessThanOrEqual(cap);
                if (
                    s === 'active' ||
                    s === 'degraded' ||
                    s === 'earlyLimits' ||
                    (size === 0 && s.startsWith('quiet'))
                )
                    expect(requests).toBe(fixed.requests);
                if (s === 'quietHour' && size)
                    expect(operations).toBe(cap === 5 ? 12 : 7);
                if (s === 'quietDay' && size)
                    expect(operations).toBe({ 5: 96, 10: 49, 15: 35 }[cap]);
                if (s === 'resumes') expect(recovery).toBe(cap);
                if (s === 'firstPR') expect(recovery).toBe(5);
                if (s === 'limited' || s === 'earlyLimits')
                    expect(recovery).toBe(0);
                if (s === 'restarts')
                    expect(requests).toBe(
                        simulate('quietDay', size, budget, cap).requests
                    );
            }
        }
    }
    console.info(rows.join('\n'));
});
