import { migrateCIFilters } from '../utils/ciFilters';
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import browser from 'webextension-polyfill';
import type {
    FilterState,
    SortOption,
    PullRequest,
    AppData,
    AppDataMutation,
    GroupingPreferences,
    GroupingMutation,
} from '../types';
import { decryptAppData, decryptHiddenPrIds } from '../services/secureStorage';
import type { AuthState } from './useAuth';
import { isReviewedOnly } from '../utils/discoverySources';
import {
    applyGroupingMutation,
    normalizeGroupingPreferences,
    sameGroupingPreferences,
} from '../utils/groupingPreferences';

const DEFAULT_FILTERS: FilterState = {
    showDrafts: true,
    showReady: true,
    showHidden: false,
    showReviewed: true,
    ageFilter: 'all',
    reviewStatus: ['approved', 'changes-requested', 'pending'],
    ciStatus: ['passing', 'failing', 'pending', 'no-ci', 'unknown'],
    ciStatusVersion: 1,
};

const REFRESH_COMMUNICATION_ERROR = 'Unable to refresh PRs. Please try again.';
const QUERY_COMMUNICATION_ERROR =
    'Unable to update the custom query. Please try again.';

export function usePullRequests(password: string, authState: AuthState) {
    const [pullRequests, setPullRequests] = useState<PullRequest[]>([]);
    const [searchTerm, setSearchTerm] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [filterState, setFilterState] =
        useState<FilterState>(DEFAULT_FILTERS);
    const [sortOption, setSortOption] = useState<SortOption>('newest');
    const [customQuery, setCustomQuery] = useState<string>('');
    const [customQueryInput, setCustomQueryInput] = useState<string>('');
    const [isCustomQueryActive, setIsCustomQueryActive] =
        useState<boolean>(false);
    const [notificationsEnabled, setNotificationsEnabled] =
        useState<boolean>(true);
    const [globalError, setGlobalError] = useState<string>('');
    const [lastSuccessfulRefreshAt, setLastSuccessfulRefreshAt] = useState<
        string | undefined
    >(undefined);
    const [groupingPreferences, setGroupingPreferences] =
        useState<GroupingPreferences>(normalizeGroupingPreferences(undefined));
    const [hasLoaded, setHasLoaded] = useState(false);
    const [isStartupRefreshing, setIsStartupRefreshing] = useState(true);
    const [pendingHiddenIds, setPendingHiddenIds] = useState<
        ReadonlySet<number>
    >(() => new Set());
    const startupRefreshRef = useRef<Promise<void> | null>(null);
    const refreshOperationRef = useRef<symbol | null>(null);
    const filterWritesRef = useRef({ revision: 0, pending: 0 });
    const hasCachedPullRequestsRef = useRef(false);
    const pendingHiddenChanges = useRef(new Map<number, boolean>());
    const groupingRef = useRef(groupingPreferences);
    // Saved state plus ordered explicit operations drives the optimistic view.
    // Search expansion never enters this queue or changes encrypted preferences.
    const savedGroupingRef = useRef(groupingPreferences);
    const pendingGroupingRef = useRef<GroupingMutation[]>([]);
    const groupingQueueRef = useRef<Promise<void>>(Promise.resolve());
    const groupingRevisionRef = useRef(0);
    const groupingSessionRef = useRef({ password, authState });

    const requestPullRequestReloadRef = useRef<(() => Promise<void>) | null>(
        null
    );
    const reloadStateRef = useRef<{
        inFlight: Promise<void> | null;
        trailingRequested: boolean;
    }>({ inFlight: null, trailingRequested: false });

    const persistAppDataMutation = async (mutation: AppDataMutation) => {
        const updated = await browser.runtime.sendMessage({
            type: 'UPDATE_APP_DATA',
            mutation,
        });
        if (updated !== true) {
            throw new Error('Background rejected app-data update');
        }
    };

    const loadPullRequests = useCallback(async () => {
        console.log('Loading pull requests from storage...');
        try {
            if (password && authState === 'authenticated') {
                const groupingRevision = groupingRevisionRef.current;
                const filterWrites = filterWritesRef.current;
                const filterRevision = filterWrites.revision;
                const appData = await decryptAppData<AppData>(password);
                if (
                    groupingRevision === groupingRevisionRef.current &&
                    pendingGroupingRef.current.length === 0 &&
                    groupingSessionRef.current.password === password &&
                    groupingSessionRef.current.authState === authState
                ) {
                    const grouping = normalizeGroupingPreferences(
                        appData?.preferences?.grouping
                    );
                    savedGroupingRef.current = grouping;
                    groupingRef.current = grouping;
                    setGroupingPreferences(grouping);
                }
                if (appData && appData.pullRequests) {
                    console.log('Loaded pull requests from encrypted storage');

                    // Load hidden IDs to ensuring UI matches source of truth
                    let hiddenIds: number[] = [];
                    try {
                        hiddenIds = await decryptHiddenPrIds(password);
                    } catch (e) {
                        console.error('Failed to load hidden IDs', e);
                    }
                    const hiddenSet = new Set(hiddenIds);

                    const mergedPRs = (
                        appData.pullRequests as PullRequest[]
                    ).map((pr) => ({
                        ...pr,
                        hidden:
                            pendingHiddenChanges.current.get(pr.id) ??
                            hiddenSet.has(pr.id),
                    }));

                    setPullRequests(mergedPRs);
                    hasCachedPullRequestsRef.current = mergedPRs.length > 0;

                    // Load preferences
                    if (appData.preferences) {
                        if (
                            typeof appData.preferences.notificationsEnabled ===
                            'boolean'
                        ) {
                            setNotificationsEnabled(
                                appData.preferences.notificationsEnabled
                            );
                        }
                        if (appData.preferences.customQuery) {
                            setCustomQuery(appData.preferences.customQuery);
                            setCustomQueryInput(
                                appData.preferences.customQuery
                            );
                            setIsCustomQueryActive(true);
                        }
                        if (
                            appData.preferences.filters &&
                            filterWrites.pending === 0 &&
                            filterWrites.revision === filterRevision
                        ) {
                            setFilterState(
                                migrateCIFilters({
                                    ...DEFAULT_FILTERS,
                                    ciStatusVersion: undefined,
                                    ...appData.preferences.filters,
                                    showReviewed:
                                        appData.preferences.filters
                                            .showReviewed ?? true,
                                })
                            );
                        }
                        if (appData.preferences.sort) {
                            setSortOption(appData.preferences.sort);
                        }
                    }
                }
                setLastSuccessfulRefreshAt(appData?.lastSuccessfulRefreshAt);
            }
        } catch (error) {
            console.error('Error loading pull requests:', error);
        }
    }, [password, authState]);

    const requestPullRequestRefresh = async (
        query?: string | null
    ): Promise<void> => {
        const completed = await browser.runtime.sendMessage({
            type: 'CHECK_PRS',
            password,
            manual: true,
            ...(typeof query === 'undefined' ? {} : { customQuery: query }),
        });
        if (completed !== true) {
            throw new Error('Background refresh did not complete');
        }
    };

    const runLoadingOperation = async (
        operation: (isCurrent: () => boolean) => Promise<void>,
        userMessage: string,
        logMessage: string
    ): Promise<void> => {
        if (
            authState !== 'authenticated' ||
            !password ||
            refreshOperationRef.current
        )
            return;

        const request = Symbol();
        refreshOperationRef.current = request;
        const isCurrent = () => refreshOperationRef.current === request;
        setIsLoading(true);
        setGlobalError('');
        try {
            await operation(isCurrent);
        } catch (error) {
            console.error(logMessage, error);
            if (isCurrent()) setGlobalError(userMessage);
        } finally {
            if (isCurrent()) {
                refreshOperationRef.current = null;
                setIsLoading(false);
            }
        }
    };

    const requestPullRequestReload = useCallback((): Promise<void> => {
        const reloadState = reloadStateRef.current;
        if (reloadState.inFlight) {
            reloadState.trailingRequested = true;
            return reloadState.inFlight;
        }

        const operation = (async () => {
            try {
                do {
                    reloadState.trailingRequested = false;
                    await loadPullRequests();
                } while (reloadState.trailingRequested);
            } finally {
                reloadState.inFlight = null;
            }
        })();
        reloadState.inFlight = operation;
        return operation;
    }, [loadPullRequests]);

    useEffect(() => {
        const reloadState = reloadStateRef.current;
        requestPullRequestReloadRef.current = requestPullRequestReload;
        return () => {
            requestPullRequestReloadRef.current = null;
            reloadState.trailingRequested = false;
        };
    }, [requestPullRequestReload]);

    // Listen for messages from background script
    useEffect(() => {
        function handleMessage(message: unknown) {
            if (!message || typeof message !== 'object') return;
            const typedMessage = message as Record<string, unknown>;

            if (
                typedMessage.type === 'SHOW_ERROR' &&
                typeof typedMessage.message === 'string'
            ) {
                setGlobalError(typedMessage.message);
            } else if (typedMessage.type === 'DATA_UPDATED') {
                console.log(
                    'Received DATA_UPDATED message; storage change owns the UI reload'
                );
            } else if (typedMessage.type === 'AUTH_STATE_CHANGED') {
                console.log(
                    'Received AUTH_STATE_CHANGED message, checking auth state...'
                );
                setTimeout(() => {
                    if (requestPullRequestReloadRef.current) {
                        void requestPullRequestReloadRef.current();
                    }
                }, 100);
            }
        }
        if (browser.runtime && browser.runtime.onMessage) {
            browser.runtime.onMessage.addListener(handleMessage);
            return () => {
                browser.runtime.onMessage.removeListener(handleMessage);
            };
        }
    }, []);

    // Storage listener
    useEffect(() => {
        const storageListener = (
            changes: Record<string, browser.Storage.StorageChange>
        ) => {
            if (
                changes.encryptedAppData &&
                password &&
                authState === 'authenticated'
            ) {
                console.log('Encrypted app data changed, reloading...');
                void requestPullRequestReload();
            }
        };

        if (browser.storage?.onChanged?.addListener) {
            browser.storage.onChanged.addListener(storageListener);
        }

        return () => {
            if (browser.storage?.onChanged?.removeListener) {
                browser.storage.onChanged.removeListener(storageListener);
            }
        };
    }, [password, authState, requestPullRequestReload]);

    // Initial load
    useEffect(() => {
        let current = true;
        if (authState === 'authenticated') {
            void (async () => {
                try {
                    await requestPullRequestReload();
                } finally {
                    if (current) setHasLoaded(true);
                }
            })();
        } else {
            setHasLoaded(false);
            setIsLoading(false);
        }
        return () => {
            current = false;
        };
    }, [authState, requestPullRequestReload]);

    // Keep the first refresh independent of password verification and cached data hydration.
    useEffect(() => {
        if (authState !== 'authenticated' || !password) return;
        const request = Symbol();
        refreshOperationRef.current = request;
        // React can replay the effect on mount. Both passes share the same request.
        startupRefreshRef.current ??= browser.runtime
            .sendMessage({
                type: 'CHECK_PRS',
                password,
            })
            .then((completed) => {
                if (completed !== true)
                    throw new Error('Background refresh did not complete');
            })
            .catch((error) => {
                console.error(
                    'Failed to request the initial PR refresh:',
                    error
                );
            });
        void (async () => {
            try {
                await startupRefreshRef.current;
                if (refreshOperationRef.current !== request) return;
                // Storage changes own ordinary reloads. When there is no cached
                // list, confirm the committed result before showing an empty state.
                await (hasCachedPullRequestsRef.current
                    ? reloadStateRef.current.inFlight
                    : requestPullRequestReload());
            } finally {
                if (refreshOperationRef.current === request) {
                    refreshOperationRef.current = null;
                    setIsStartupRefreshing(false);
                }
            }
        })();
        return () => {
            // Retire any popup operation so a pending query write cannot start
            // a follow-up refresh after this authenticated session unmounts.
            refreshOperationRef.current = null;
        };
    }, [authState, password, requestPullRequestReload]);

    useEffect(() => {
        if (
            groupingSessionRef.current.password === password &&
            groupingSessionRef.current.authState === authState
        )
            return;
        groupingSessionRef.current = { password, authState };
        groupingRevisionRef.current++;
        pendingGroupingRef.current = [];
        const defaults = normalizeGroupingPreferences(undefined);
        savedGroupingRef.current = defaults;
        groupingRef.current = defaults;
        setGroupingPreferences(defaults);
        if (authState === 'authenticated')
            void requestPullRequestReloadRef.current?.();
    }, [password, authState]);

    const persistGroupingMutation = (mutation: GroupingMutation) => {
        if (!password || authState !== 'authenticated') return;
        const next = applyGroupingMutation(groupingRef.current, mutation);
        if (sameGroupingPreferences(groupingRef.current, next)) return;
        const session = groupingSessionRef.current;
        groupingRevisionRef.current++;
        pendingGroupingRef.current.push(mutation);
        groupingRef.current = next;
        setGroupingPreferences(next);
        // The background is the durable writer; this queue also preserves click
        // order and prevents earlier storage reloads from undoing pending actions.
        const operation = groupingQueueRef.current.then(async () => {
            if (session !== groupingSessionRef.current) return;
            try {
                await persistAppDataMutation(mutation);
                if (session !== groupingSessionRef.current) return;
                savedGroupingRef.current = applyGroupingMutation(
                    savedGroupingRef.current,
                    mutation
                );
            } catch (error) {
                if (session !== groupingSessionRef.current) return;
                console.error('Failed to save grouping preferences:', error);
                setGlobalError(
                    'Unable to save grouping preferences. Please try again.'
                );
            } finally {
                if (session === groupingSessionRef.current) {
                    pendingGroupingRef.current.shift();
                    const reconciled = pendingGroupingRef.current.reduce(
                        applyGroupingMutation,
                        savedGroupingRef.current
                    );
                    groupingRef.current = reconciled;
                    setGroupingPreferences(reconciled);
                    if (pendingGroupingRef.current.length === 0)
                        void requestPullRequestReloadRef.current?.();
                }
            }
        });
        groupingQueueRef.current = operation;
    };

    const handleGroupingModeChange = (mode: GroupingPreferences['mode']) =>
        persistGroupingMutation({ kind: 'set-grouping-mode', mode });
    const handleRepositoryToggle = (repository: string) => {
        if (searchTerm.length > 0) return;
        persistGroupingMutation({
            kind: 'set-repositories-collapsed',
            repositories: [repository],
            collapsed:
                !groupingRef.current.collapsedRepositories.includes(repository),
        });
    };
    const handleRepositoriesCollapsed = (
        repositories: string[],
        collapsed: boolean
    ) => {
        if (searchTerm.length > 0) return;
        persistGroupingMutation({
            kind: 'set-repositories-collapsed',
            repositories,
            collapsed,
        });
    };

    const applyFiltersAndSort = useCallback(
        (filters: FilterState, prs: PullRequest[], sort: SortOption) => {
            let filtered = prs.filter((pr) => {
                if (!filters.showHidden && pr.hidden) return false;
                if (!filters.showReviewed && isReviewedOnly(pr)) return false;

                if (pr.draft && !filters.showDrafts) return false;
                if (!pr.draft && !filters.showReady) return false;
                if (filters.ageFilter !== 'all') {
                    const days =
                        (Date.now() - new Date(pr.created_at).getTime()) /
                        (1000 * 60 * 60 * 24);
                    if (filters.ageFilter === 'today' && days > 1) return false;
                    if (filters.ageFilter === 'week' && days > 7) return false;
                    if (filters.ageFilter === 'older' && days <= 7)
                        return false;
                }
                if (
                    filters.reviewStatus.length > 0 &&
                    pr.review_status &&
                    !filters.reviewStatus.includes(pr.review_status)
                )
                    return false;
                if (
                    filters.ciStatus.length > 0 &&
                    !filters.ciStatus.includes(pr.ci_status ?? 'unknown')
                )
                    return false;
                return true;
            });

            filtered = [...filtered].sort((a, b) => {
                switch (sort) {
                    case 'newest':
                        return (
                            new Date(b.created_at).getTime() -
                            new Date(a.created_at).getTime()
                        );
                    case 'oldest':
                        return (
                            new Date(a.created_at).getTime() -
                            new Date(b.created_at).getTime()
                        );
                    case 'urgent':
                        return (
                            b.requested_reviewers.length -
                            a.requested_reviewers.length
                        );
                    case 'most-stale': {
                        const aReviewed = a.review_status === 'approved';
                        const bReviewed = b.review_status === 'approved';
                        if (aReviewed !== bReviewed) return aReviewed ? 1 : -1;
                        return (
                            new Date(a.created_at).getTime() -
                            new Date(b.created_at).getTime()
                        );
                    }
                    default:
                        return 0;
                }
            });
            return filtered;
        },
        []
    );

    const filteredPRs = useMemo(() => {
        const normalizedSearchTerm = searchTerm.toLowerCase();
        return applyFiltersAndSort(
            filterState,
            pullRequests,
            sortOption
        ).filter(
            (pr) =>
                pr.title.toLowerCase().includes(normalizedSearchTerm) ||
                pr.repository.name.toLowerCase().includes(normalizedSearchTerm)
        );
    }, [
        applyFiltersAndSort,
        filterState,
        pullRequests,
        searchTerm,
        sortOption,
    ]);

    const handleFilterChange = async (filters: FilterState) => {
        setFilterState(filters);
        if (!password || authState !== 'authenticated') return;

        // An older storage read must not undo an optimistic filter change.
        const writes = filterWritesRef.current;
        writes.revision++;
        writes.pending++;
        try {
            await persistAppDataMutation({ kind: 'set-filters', filters });
        } catch (error) {
            console.error(
                'Failed to update filters in encrypted storage:',
                error
            );
        } finally {
            writes.revision++;
            writes.pending--;
            if (writes.pending === 0)
                void requestPullRequestReloadRef.current?.();
        }
    };

    const handleSortChange = async (sort: SortOption) => {
        setSortOption(sort);
        if (password && authState === 'authenticated') {
            try {
                await persistAppDataMutation({ kind: 'set-sort', sort });
            } catch (error) {
                console.error(
                    'Failed to update sort in encrypted storage:',
                    error
                );
            }
        }
    };

    const handleResetFilters = () => handleFilterChange(DEFAULT_FILTERS);

    const handleSearch = (e: React.ChangeEvent<HTMLInputElement>) => {
        setSearchTerm(e.target.value);
    };

    const handleSaveCustomQuery = async () => {
        await runLoadingOperation(
            async (isCurrent) => {
                setCustomQuery(customQueryInput);
                setIsCustomQueryActive(true);
                await persistAppDataMutation({
                    kind: 'set-custom-query',
                    customQuery: customQueryInput,
                });
                if (isCurrent())
                    await requestPullRequestRefresh(customQueryInput);
            },
            QUERY_COMMUNICATION_ERROR,
            'Failed to update the custom query:'
        );
    };

    const handleResetCustomQuery = async () => {
        await runLoadingOperation(
            async (isCurrent) => {
                setCustomQuery('');
                setCustomQueryInput('');
                setIsCustomQueryActive(false);
                await persistAppDataMutation({
                    kind: 'set-custom-query',
                    customQuery: null,
                });
                if (isCurrent()) await requestPullRequestRefresh(null);
            },
            QUERY_COMMUNICATION_ERROR,
            'Failed to reset the custom query:'
        );
    };

    const handleToggleNotifications = async () => {
        const newValue = !notificationsEnabled;
        setNotificationsEnabled(newValue);

        if (password && authState === 'authenticated') {
            try {
                await persistAppDataMutation({
                    kind: 'set-notifications-enabled',
                    enabled: newValue,
                });
            } catch (error) {
                console.error(
                    'Failed to update notifications setting in encrypted storage:',
                    error
                );
            }
        }
    };

    const toggleHidePR = async (id: number) => {
        const pr = pullRequests.find((item) => item.id === id);
        const pending = pendingHiddenChanges.current;
        if (
            !pr ||
            pending.has(id) ||
            !password ||
            authState !== 'authenticated'
        )
            return;

        const hidden = !pr.hidden;
        const update = (value: boolean) =>
            setPullRequests((items) =>
                items.map((item) =>
                    item.id === id ? { ...item, hidden: value } : item
                )
            );
        pending.set(id, hidden);
        setPendingHiddenIds(new Set(pending.keys()));
        update(hidden);
        try {
            await persistAppDataMutation({ kind: 'set-hidden', id, hidden });
            // A reload which began before persistence may still contain the old value.
            await reloadStateRef.current.inFlight;
        } catch (error) {
            pending.delete(id);
            update(!hidden);
            setGlobalError(
                'Could not update the pull request visibility. Please try again.'
            );
            console.error('Failed to update hidden status in storage:', error);
            // Reconcile with the authoritative hidden IDs if a write only partially completed.
            void requestPullRequestReload();
        } finally {
            pending.delete(id);
            setPendingHiddenIds(new Set(pending.keys()));
        }
    };

    const refreshPullRequests = async () => {
        await runLoadingOperation(
            () => requestPullRequestRefresh(),
            REFRESH_COMMUNICATION_ERROR,
            'Failed to request a pull-request refresh:'
        );
    };

    return {
        groupingPreferences,
        handleGroupingModeChange,
        handleRepositoryToggle,
        handleRepositoriesCollapsed,
        pullRequests,
        lastSuccessfulRefreshAt,
        filteredPRs,
        searchTerm,
        isLoading: isLoading || isStartupRefreshing,
        isHydrating: !hasLoaded,
        isInitialLoading:
            !hasLoaded || (isStartupRefreshing && pullRequests.length === 0),
        filterState,
        sortOption,
        customQuery,
        customQueryInput,
        setCustomQueryInput,
        isCustomQueryActive,
        notificationsEnabled,
        globalError,
        setGlobalError,
        handleFilterChange,
        handleSortChange,
        handleResetFilters,
        handleSearch,
        handleSaveCustomQuery,
        handleResetCustomQuery,
        handleToggleNotifications,
        refreshPullRequests,
        toggleHidePR,
        pendingHiddenIds,
    };
}
