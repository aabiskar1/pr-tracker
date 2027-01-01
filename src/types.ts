export type CIStatus = 'passing' | 'failing' | 'pending' | 'no-ci' | 'unknown';

export type GitHubReview = {
    state: string;
    user: {
        id: number;
    };
};

export type GitHubCheckRun = {
    conclusion: string | null;
    status: string;
};

export type GitHubChecksResponse = {
    check_runs: GitHubCheckRun[];
};

export type PullRequest = {
    // Absent in legacy snapshots. Custom results deliberately have no sources.
    discoverySources?: ('authored' | 'review-requested' | 'reviewed')[];
    id: number;
    title: string;
    html_url: string;
    repository: {
        name: string;
        full_name?: string;
    };
    state: string;
    draft: boolean;
    created_at: string;
    updated_at?: string;
    requested_reviewers: { login: string; avatar_url: string }[];
    review_status?: 'approved' | 'changes-requested' | 'pending';
    ci_status?: CIStatus;
    author?: { login: string; avatar_url: string };
    base?: {
        repo: {
            name: string;
            url: string;
        };
    };
    user?: {
        login: string;
        avatar_url: string;
    };
    hidden?: boolean;
};

export type SearchHold = { id: string; matches?: number };
export type SearchAction = 'continue' | 'pause' | 'resume';

export type AppPreferences = {
    grouping?: GroupingPreferences;
    notificationsEnabled?: boolean;
    customQuery?: string;
    // Both belong to the selected encrypted query and expire when it changes.
    largeSearchAccepted?: boolean;
    searchHold?: SearchHold;
    filters?: FilterState;
    sort?: SortOption;
};

export type AppData = {
    pullRequests: PullRequest[];
    lastUpdated: string;
    lastSuccessfulRefreshAt?: string;
    // Present only while the saved query differs from the last complete snapshot.
    snapshotQuery?: string | null;
    preferences?: AppPreferences;
    oldPullRequests?: PullRequest[];
    pendingNotificationPullRequestIds?: number[];
};

export type FilterState = {
    showReviewed: boolean;
    showDrafts: boolean;
    showReady: boolean;
    showHidden: boolean;
    ageFilter: 'all' | 'today' | 'week' | 'older';
    reviewStatus: ('approved' | 'changes-requested' | 'pending')[];
    ciStatus: CIStatus[];
    ciStatusVersion?: 1;
};

export type SortOption = 'newest' | 'oldest' | 'urgent' | 'most-stale';

export type GroupingPreferences = {
    mode: 'none' | 'repository';
    collapsedRepositories: string[];
};

export type GroupingMutation =
    | { kind: 'set-grouping-mode'; mode: GroupingPreferences['mode'] }
    | {
          kind: 'set-repositories-collapsed';
          repositories: string[];
          collapsed: boolean;
      };

export type AppDataMutation =
    | GroupingMutation
    | { kind: 'set-filters'; filters: FilterState }
    | { kind: 'set-sort'; sort: SortOption }
    | { kind: 'set-notifications-enabled'; enabled: boolean }
    | { kind: 'set-hidden'; id: number; hidden: boolean };

export type ThemePreference = 'light' | 'dark' | 'auto';
