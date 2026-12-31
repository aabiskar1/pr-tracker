import type { AppData, PullRequest } from '../types';
import { updateEncryptedAppData } from './appDataStore';
import { createNotification } from './notifications';
import {
    assertRefreshSessionValid,
    isRefreshSessionInvalidated,
    type RefreshSessionContext,
} from './refreshSession';
import { constants, state } from './state';
import { isReviewedOnly } from '../utils/discoverySources';

export type PendingNotificationReplayResult =
    | 'displayed'
    | 'disabled'
    | 'manager-throttled'
    | 'throttled'
    | 'failed'
    | 'invalidated'
    | 'no-pending';

let replayQueue: Promise<void> = Promise.resolve();

const uniqueIds = (ids: number[]): number[] => Array.from(new Set(ids));

// Compare against the same encrypted state that owns the last complete result.
// Call before replacing the snapshot, its query marker or its success time.
export async function advancePullRequestNotificationState(
    appData: AppData,
    currentPullRequests: PullRequest[],
    notifyOnFirstRun: () => Promise<boolean>
): Promise<void> {
    const previous = appData.oldPullRequests ?? [];
    appData.oldPullRequests = currentPullRequests;

    if (appData.snapshotQuery !== undefined) {
        // Even overlapping IDs belonged to the previous search's pending set.
        appData.pendingNotificationPullRequestIds = [];
        return;
    }

    const eligiblePRs = currentPullRequests.filter((pr) => !isReviewedOnly(pr));
    const currentIds = new Set(eligiblePRs.map((pr) => pr.id));
    const pending = (appData.pendingNotificationPullRequestIds ?? []).filter(
        (id) => currentIds.has(id)
    );
    // An empty successful search is a baseline too. Older records may only
    // have the comparison list, without a successful refresh timestamp.
    if (
        appData.lastSuccessfulRefreshAt ||
        previous.length > 0 ||
        (await notifyOnFirstRun())
    ) {
        const previouslyEligible = new Set(
            previous.filter((pr) => !isReviewedOnly(pr)).map((pr) => pr.id)
        );
        for (const id of currentIds) {
            if (!previouslyEligible.has(id)) pending.push(id);
        }
    }
    appData.pendingNotificationPullRequestIds = uniqueIds(pending);
}

async function runPendingNotificationReplay(
    password: string,
    refreshSession: RefreshSessionContext
): Promise<PendingNotificationReplayResult> {
    try {
        let result: PendingNotificationReplayResult = 'no-pending';
        let shouldWrite = false;
        await updateEncryptedAppData(
            password,
            async (appData) => {
                assertRefreshSessionValid(refreshSession);
                if (appData.snapshotQuery !== undefined) return;
                const currentIds = new Set(
                    appData.pullRequests
                        .filter((pr) => !isReviewedOnly(pr))
                        .map((pr) => pr.id)
                );
                const storedPendingIds = uniqueIds(
                    appData.pendingNotificationPullRequestIds ?? []
                );
                const pendingIds = storedPendingIds.filter((id) =>
                    currentIds.has(id)
                );

                if (pendingIds.length !== storedPendingIds.length) {
                    appData.pendingNotificationPullRequestIds = pendingIds;
                    shouldWrite = true;
                }
                if (pendingIds.length === 0) return;

                const now = Date.now();
                if (
                    now - state.lastNewPRNotificationTime <
                    constants.NOTIFICATION_THROTTLE_MS
                ) {
                    result = 'manager-throttled';
                    return;
                }

                result = await createNotification(
                    undefined,
                    {
                        type: 'basic',
                        iconUrl: constants.NOTIFICATION_ICON,
                        title: 'New Pull Requests',
                        message: `You have ${pendingIds.length} new pull request${pendingIds.length > 1 ? 's' : ''}!`,
                    },
                    false,
                    refreshSession
                );

                if (result !== 'displayed') return;

                assertRefreshSessionValid(refreshSession);
                state.lastNewPRNotificationTime = now;
                const deliveredIds = new Set(pendingIds);
                appData.pendingNotificationPullRequestIds =
                    storedPendingIds.filter((id) => !deliveredIds.has(id));
                shouldWrite = true;
            },
            {
                isValid: refreshSession.isValid,
                shouldWrite: () => shouldWrite,
            }
        );
        assertRefreshSessionValid(refreshSession);
        return result;
    } catch (error) {
        if (isRefreshSessionInvalidated(error, refreshSession)) {
            return 'invalidated';
        }
        console.error('Failed to replay pending PR notifications:', error);
        return 'failed';
    }
}

export function replayPendingPullRequestNotifications(
    password: string,
    refreshSession: RefreshSessionContext
): Promise<PendingNotificationReplayResult> {
    const replay = replayQueue.then(() =>
        runPendingNotificationReplay(password, refreshSession)
    );
    replayQueue = replay.then(
        () => undefined,
        () => undefined
    );
    return replay;
}

export function replayPendingPullRequestNotificationsForActiveSession(): Promise<PendingNotificationReplayResult> {
    const password = state.sessionPassword;
    if (!password || state.sessionLocked) {
        return Promise.resolve('invalidated');
    }

    const generation = state.sessionGeneration;
    const controller = new AbortController();
    return replayPendingPullRequestNotifications(password, {
        signal: controller.signal,
        isValid: () =>
            state.sessionGeneration === generation && !state.sessionLocked,
    });
}
