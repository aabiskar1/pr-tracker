import { validateCustomQuery, type QueryError } from '../utils/customQuery';
import { migrateCIFilters } from '../utils/ciFilters';
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import browser from 'webextension-polyfill';
import type {
    FilterState,
    SortOption,
    PullRequest,
    AppData,
    AppDataMutation,
    SearchAction,
    SearchHold,
    GroupingPreferences,
    GroupingMutation,
} from '../types';
import { decryptAppData, decryptHiddenPrIds } from '../services/secureStorage';
import type { AuthState } from './useAuth';
import { useRefreshPreview } from './useRefreshPreview';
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

const RECONNECT =
    'The background session changed. Reopen PR Tracker and try again.';
const REFRESH_COMMUNICATION_ERROR = 'Unable to refresh PRs. Please try again.';
const QUERY_COMMUNICATION_ERROR =
    'Unable to update the custom query. Please try again.';

export function usePullRequests(
    password: string,
    authState: AuthState,
    previewPort?: string
) {
    const [committed, setCommitted] = useState<PullRequest[]>([]);
    const [searchTerm, setSearchTerm] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [filterState, setFilterState] =
        useState<FilterState>(DEFAULT_FILTERS);
    const [sortOption, setSortOption] = useState<SortOption>('newest');
    const [customQuery, setCustomQuery] = useState<string>('');
    const [customQueryInput, setQueryInput] = useState<string>('');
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
    const [previousQueryResults, setPreviousQueryResults] = useState(false);
    const [hiddenIds, setHiddenIds] = useState<ReadonlySet<number> | null>(
        null
    );
    const [queryError, setQueryError] = useState<QueryError>();
    const [searchHold, setSearchHold] = useState<SearchHold>();
    const loadedQuery = useRef<string | undefined>(undefined);
    const queryInputEdited = useRef(false);
    const startupRefreshRef = useRef<Promise<void> | null>(null);
    const refreshOperationRef = useRef<symbol | null>(null);
    const preferenceWritesRef = useRef({ revision: 0, pending: 0 });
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
                const preferenceWrites = preferenceWritesRef.current;
                const preferenceRevision = preferenceWrites.revision;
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
                if (appData) {
                    console.log('Loaded pull requests from encrypted storage');

                    // Hydrate visibility even when no snapshot has been committed yet.
                    const hiddenSet = new Set(
                        await decryptHiddenPrIds(password)
                    );
                    for (const [id, hidden] of pendingHiddenChanges.current) {
                        if (hidden) hiddenSet.add(id);
                        else hiddenSet.delete(id);
                    }
                    const mergedPRs = (appData.pullRequests ?? []).map(
                        (pr) => ({
                            ...pr,
                            hidden: hiddenSet.has(pr.id),
                        })
                    );

                    if (
                        groupingSessionRef.current.password !== password ||
                        groupingSessionRef.current.authState !== authState
                    )
                        return;
                    const query = appData.preferences?.customQuery ?? '';
                    setSearchHold(
                        query ? appData.preferences?.searchHold : undefined
                    );
                    if (loadedQuery.current !== query) {
                        loadedQuery.current = query;
                        setCustomQuery(query);
                        // A save or reset can finish decrypting after the user
                        // has started typing their next query.
                        if (!queryInputEdited.current) {
                            setQueryInput(query);
                            setQueryError(
                                query ? validateCustomQuery(query) : undefined
                            );
                        }
                        setIsCustomQueryActive(Boolean(query));
                    }
                    setPreviousQueryResults(
                        appData.snapshotQuery !== undefined
                    );
                    setHiddenIds(hiddenSet);
                    setCommitted(mergedPRs);
                    hasCachedPullRequestsRef.current = mergedPRs.length > 0;

                    // Load preferences
                    if (
                        appData.preferences &&
                        preferenceWrites.pending === 0 &&
                        preferenceWrites.revision === preferenceRevision
                    ) {
                        if (
                            typeof appData.preferences.notificationsEnabled ===
                            'boolean'
                        ) {
                            setNotificationsEnabled(
                                appData.preferences.notificationsEnabled
                            );
                        }

                        if (appData.preferences.filters) {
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
                setLastSuccessfulRefreshAt(
                    appData?.snapshotQuery === undefined
                        ? appData?.lastSuccessfulRefreshAt
                        : undefined
                );
            }
        } catch (error) {
            console.error('Error loading pull requests:', error);
        }
    }, [password, authState]);

    const requestPullRequestRefresh = async (
        query?: string | null
    ): Promise<void> => {
        if (query !== undefined) queryInputEdited.current = false;
        const completed: boolean | QueryError | 'reconnect' =
            await browser.runtime.sendMessage({
                type: 'CHECK_PRS',
                password,
                ...(previewPort ? { port: previewPort } : {}),
                manual: true,
                ...(typeof query === 'undefined' ? {} : { customQuery: query }),
            });
        if (completed === 'reconnect') {
            setGlobalError(RECONNECT);
            return;
        }
        if (
            completed &&
            completed !== true &&
            completed.status === 'invalid-query'
        ) {
            if (!queryInputEdited.current) setQueryError(completed);
            return;
        }
        if (completed !== true) {
            throw new Error('Background refresh did not complete');
        }
    };

    const runLoadingOperation = async (
        operation: () => Promise<void>,
        userMessage: string,
        logMessage: string,
        replace = false
    ): Promise<void> => {
        if (
            authState !== 'authenticated' ||
            !password ||
            (refreshOperationRef.current && !replace)
        )
            return;

        const request = Symbol();
        refreshOperationRef.current = request;
        const isCurrent = () => refreshOperationRef.current === request;
        if (replace) setIsStartupRefreshing(false);
        setIsLoading(true);
        setGlobalError('');
        try {
            await operation();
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

    // A preference write can reload the same empty list during a refresh.
    // Join any storage-driven reload before deciding if a final read is needed.
    const confirmSnapshot = useCallback(async () => {
        await reloadStateRef.current.inFlight;
        if (!hasCachedPullRequestsRef.current)
            await requestPullRequestReloadRef.current?.();
    }, []);

    // Keep the first refresh independent of password verification and cached data hydration.
    useEffect(() => {
        if (authState !== 'authenticated' || !password) return;
        const request = Symbol();
        refreshOperationRef.current = request;
        // React can replay the effect on mount. Both passes share the same request.
        startupRefreshRef.current ??= browser.runtime
            .sendMessage<unknown, boolean | QueryError>({
                type: 'CHECK_PRS',
                password,
            })
            .then((completed) => {
                // Hydration associates a saved validation error with its original text.
                if (
                    completed !== true &&
                    (!completed || completed.status !== 'invalid-query')
                )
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
                await confirmSnapshot();
            } finally {
                if (refreshOperationRef.current === request) {
                    refreshOperationRef.current = null;
                    setIsStartupRefreshing(false);
                }
            }
        })();
        return () => {
            refreshOperationRef.current = null;
            loadedQuery.current = undefined;
        };
    }, [authState, password, confirmSnapshot]);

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
                    // A read started during this write may still contain the old grouping.
                    groupingRevisionRef.current++;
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

    const preview = useRefreshPreview(
        authState === 'authenticated' &&
            !!password &&
            hasLoaded &&
            hiddenIds !== null
            ? previewPort
            : undefined,
        confirmSnapshot
    );
    const pullRequests = useMemo(() => {
        if (
            committed.length ||
            !preview ||
            preview.query !== (customQuery || null) ||
            !hiddenIds
        )
            return committed;
        const cards = preview.getCards();
        if (hiddenIds.size > 0) {
            cards.forEach((pr, index) => {
                if (hiddenIds.has(pr.id))
                    cards[index] = { ...pr, hidden: true };
            });
        }
        return cards;
    }, [preview, customQuery, hiddenIds, committed]);

    const applyFiltersAndSort = useCallback(
        (filters: FilterState, prs: PullRequest[], sort: SortOption) => {
            const filtered = prs.filter((pr) => {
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

            filtered.sort((a, b) => {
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

    // A snapshot or another preference can finish saving while the user
    // changes their view. Ignore older reads until the pending writes settle.
    const savePreference = async (mutation: AppDataMutation) => {
        if (!password || authState !== 'authenticated') return;
        const writes = preferenceWritesRef.current;
        writes.revision++;
        writes.pending++;
        try {
            await persistAppDataMutation(mutation);
        } catch (error) {
            console.error(
                'Failed to update preferences in encrypted storage:',
                error
            );
        } finally {
            writes.revision++;
            writes.pending--;
            if (writes.pending === 0)
                void requestPullRequestReloadRef.current?.();
        }
    };

    const handleFilterChange = (filters: FilterState) => {
        setFilterState(filters);
        return savePreference({ kind: 'set-filters', filters });
    };

    const handleSortChange = (sort: SortOption) => {
        setSortOption(sort);
        return savePreference({ kind: 'set-sort', sort });
    };

    const handleResetFilters = () => handleFilterChange(DEFAULT_FILTERS);

    const handleSearch = (e: React.ChangeEvent<HTMLInputElement>) => {
        setSearchTerm(e.target.value);
    };

    const handleSaveCustomQuery = async () => {
        const error = validateCustomQuery(customQueryInput);
        if (error) {
            setQueryError(error);
            return;
        }
        await runLoadingOperation(
            () => requestPullRequestRefresh(customQueryInput),
            QUERY_COMMUNICATION_ERROR,
            'Failed to update the custom query:'
        );
    };

    const handleResetCustomQuery = async () => {
        await runLoadingOperation(
            () => requestPullRequestRefresh(null),
            QUERY_COMMUNICATION_ERROR,
            'Failed to reset the custom query:',
            !!previewPort && (isCustomQueryActive || !!preview?.query)
        );
    };

    const cancelRefresh = async () => {
        if (!preview) return;
        try {
            const response = await browser.runtime.sendMessage({
                type: 'CANCEL_REFRESH',
                port: previewPort,
                id: preview.id,
            });
            if (response === 'reconnect') setGlobalError(RECONNECT);
            if (response === 'save-failed')
                setGlobalError(
                    'Refresh cancelled, but the pause could not be saved. Reset the search to prevent automatic retries.'
                );
        } catch {
            setGlobalError(
                'Could not reach the refresh. Reopen PR Tracker and try again.'
            );
        }
    };

    const decideSearch = async (action: SearchAction) => {
        if (!searchHold) return;
        await runLoadingOperation(
            async () => {
                const accepted = await browser.runtime.sendMessage({
                    type: 'SEARCH_DECISION',
                    action,
                    id: searchHold.id,
                    port: previewPort,
                });
                if (accepted === 'reconnect') {
                    setGlobalError(RECONNECT);
                    return;
                }
                if (accepted === 'save-failed')
                    throw new Error('Failed to save search decision');
                if (!accepted) await requestPullRequestReload();
            },
            QUERY_COMMUNICATION_ERROR,
            'Could not update search'
        );
    };

    const handleToggleNotifications = () => {
        const enabled = !notificationsEnabled;
        setNotificationsEnabled(enabled);
        return savePreference({ kind: 'set-notifications-enabled', enabled });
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
        const update = (value: boolean) => {
            if (preview) {
                setHiddenIds((ids) => {
                    const next = new Set(ids);
                    if (value) next.add(id);
                    else next.delete(id);
                    return next;
                });
            }
            setCommitted((items) =>
                items.map((item) =>
                    item.id === id ? { ...item, hidden: value } : item
                )
            );
        };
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
        previousQueryResults: previousQueryResults && committed.length > 0,
        previewId: committed.length ? undefined : preview?.id,
        progress: preview?.progress,
        cancelRefresh,
        searchHold: preview ? undefined : searchHold,
        decideSearch,
        filteredPRs,
        searchTerm,
        isQueryBusy: isLoading || isStartupRefreshing,
        isLoading: isLoading || isStartupRefreshing || !!preview,
        isHydrating: !hasLoaded,
        isInitialLoading:
            !hasLoaded ||
            (isStartupRefreshing &&
                committed.length === 0 &&
                filteredPRs.length === 0),
        filterState,
        sortOption,
        customQuery,
        customQueryInput,
        queryError: queryError?.message,
        setCustomQueryInput(value: string) {
            queryInputEdited.current = true;
            setQueryInput(value);
            if (queryError || (value && value === customQuery))
                setQueryError(value ? validateCustomQuery(value) : undefined);
        },
        isCustomQueryActive: isCustomQueryActive || !!preview?.query,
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
