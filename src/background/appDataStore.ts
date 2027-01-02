import { migrateCIFilters } from '../utils/ciFilters';
import { z } from 'zod';
import {
    decryptAppData,
    decryptHiddenPrIds,
    encryptAppData,
    encryptHiddenPrIds,
} from '../services/secureStorage';
import type { AppData, AppDataMutation, SearchHold } from '../types';
import {
    GroupingMutationSchemas,
    normalizeGroupingPreferences,
    applyGroupingMutation,
    sameGroupingPreferences,
} from '../utils/groupingPreferences';

type AppDataMutator = (data: AppData) => void | Promise<void>;
type AppDataUpdateOptions = {
    isValid?: () => boolean;
    beforeStore?: () => void;
    shouldWrite?: (data: AppData) => boolean;
};

const FilterStateSchema = z
    .object({
        showDrafts: z.boolean(),
        showReady: z.boolean(),
        showHidden: z.boolean(),
        showReviewed: z.boolean().default(true),
        ageFilter: z.enum(['all', 'today', 'week', 'older']),
        reviewStatus: z.array(
            z.enum(['approved', 'changes-requested', 'pending'])
        ),
        ciStatus: z.array(
            z.enum(['passing', 'failing', 'pending', 'no-ci', 'unknown'])
        ),
        ciStatusVersion: z.literal(1).optional(),
    })
    .strict();

const AppDataMutationSchema = z.discriminatedUnion('kind', [
    ...GroupingMutationSchemas,
    z
        .object({ kind: z.literal('set-filters'), filters: FilterStateSchema })
        .strict(),
    z
        .object({
            kind: z.literal('set-sort'),
            sort: z.enum(['newest', 'oldest', 'urgent', 'most-stale']),
        })
        .strict(),
    z
        .object({
            kind: z.literal('set-notifications-enabled'),
            enabled: z.boolean(),
        })
        .strict(),
    z
        .object({
            kind: z.literal('set-hidden'),
            id: z.number().int().nonnegative(),
            hidden: z.boolean(),
        })
        .strict(),
]);

let mutationQueue: Promise<void> = Promise.resolve();

function normalizeAppData(data: AppData | null): AppData {
    return {
        ...data,
        pullRequests: data?.pullRequests ?? [],
        lastUpdated: data?.lastUpdated ?? new Date().toISOString(),
        preferences: {
            ...data?.preferences,
            ...(data?.preferences?.filters
                ? {
                      filters: migrateCIFilters({
                          ...data.preferences.filters,
                          showReviewed:
                              data.preferences.filters.showReviewed ?? true,
                      }),
                  }
                : {}),
        },
        oldPullRequests: data?.oldPullRequests ?? [],
        pendingNotificationPullRequestIds:
            data?.pendingNotificationPullRequestIds ?? [],
    };
}

export function parseAppDataMutation(value: unknown): AppDataMutation | null {
    const parsed = AppDataMutationSchema.safeParse(value);
    return parsed.success ? (parsed.data as AppDataMutation) : null;
}

export function updateEncryptedAppData(
    password: string,
    mutator: AppDataMutator,
    options: AppDataUpdateOptions = {}
): Promise<AppData> {
    const assertValid = () => {
        if (options.isValid && !options.isValid()) {
            throw new Error('App-data update belongs to an invalid session');
        }
    };
    const mutation = mutationQueue.then(async () => {
        assertValid();
        const currentData = await decryptAppData<AppData>(password);
        assertValid();
        if (currentData === null) {
            throw new Error('Failed to decrypt app data for update');
        }

        const latestData = normalizeAppData(currentData);
        await mutator(latestData);
        assertValid();
        if (options.shouldWrite && !options.shouldWrite(latestData)) {
            return latestData;
        }
        await encryptAppData(latestData, password, () => {
            assertValid();
            options.beforeStore?.();
        });
        return latestData;
    });

    mutationQueue = mutation.then(
        () => undefined,
        () => undefined
    );
    return mutation;
}

export function waitForAppDataMutations(): Promise<void> {
    return mutationQueue;
}

// An unresolved implicit search (undefined) is distinct from a reset (null).
export function sameTrackingQuery(
    a: string | null | undefined,
    b: string | null | undefined
) {
    return (
        a === b ||
        (typeof a === 'string' &&
            typeof b === 'string' &&
            a.trim() === b.trim())
    );
}

// Save the selection independently of network success. Retain the identity of
// the last complete result across multiple failed changes and worker restarts.
export async function saveCustomQuery(
    password: string,
    query: string | null,
    isValid: () => boolean,
    onQueryChange: () => Promise<void>,
    hold?: SearchHold
) {
    let changed = false;
    let edited = false;
    const saved = await updateEncryptedAppData(
        password,
        async (data) => {
            data.preferences ??= {};
            const previous = data.preferences.customQuery ?? null;
            if (previous === query && !hold) return;
            edited = true;
            changed = !sameTrackingQuery(previous, query);
            if (changed) {
                await onQueryChange();
                delete data.preferences.largeSearchAccepted;
                delete data.preferences.searchHold;
            }
            if (hold) data.preferences.searchHold = hold;
            if (data.snapshotQuery === undefined) data.snapshotQuery = previous;
            // Preserve the user's text, but padding around the search doesn't
            // change which result owns the notification baseline.
            if (sameTrackingQuery(data.snapshotQuery, query))
                delete data.snapshotQuery;
            if (query === null) delete data.preferences.customQuery;
            else data.preferences.customQuery = query;
        },
        { isValid, shouldWrite: () => edited }
    );
    return {
        changed,
        hasCards: saved.pullRequests.length > 0,
        preferences: saved.preferences,
    };
}

export function applyAppDataMutation(
    password: string,
    mutation: AppDataMutation
): Promise<AppData> {
    if (
        mutation.kind === 'set-grouping-mode' ||
        mutation.kind === 'set-repositories-collapsed'
    ) {
        let changed = false;
        return updateEncryptedAppData(
            password,
            (data) => {
                const previous = normalizeGroupingPreferences(
                    data.preferences?.grouping
                );
                const next = applyGroupingMutation(previous, mutation);
                changed = !sameGroupingPreferences(previous, next);
                if (changed) {
                    data.preferences ??= {};
                    data.preferences.grouping = next;
                }
            },
            { shouldWrite: () => changed }
        );
    }
    return updateEncryptedAppData(password, async (data) => {
        data.preferences ??= {};

        switch (mutation.kind) {
            case 'set-filters':
                data.preferences.filters = migrateCIFilters(mutation.filters);
                break;
            case 'set-sort':
                data.preferences.sort = mutation.sort;
                break;
            case 'set-notifications-enabled':
                data.preferences.notificationsEnabled = mutation.enabled;
                break;
            case 'set-hidden': {
                const hiddenIds = new Set(await decryptHiddenPrIds(password));
                if (mutation.hidden) {
                    hiddenIds.add(mutation.id);
                } else {
                    hiddenIds.delete(mutation.id);
                }
                await encryptHiddenPrIds(Array.from(hiddenIds), password);

                const applyHiddenState = (
                    pr: AppData['pullRequests'][number]
                ) =>
                    pr.id === mutation.id
                        ? { ...pr, hidden: mutation.hidden }
                        : pr;
                data.pullRequests = data.pullRequests.map(applyHiddenState);
                data.oldPullRequests =
                    data.oldPullRequests?.map(applyHiddenState) ?? [];
                break;
            }
        }
    });
}
