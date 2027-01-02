import { SEARCH_RESULT_LIMIT } from '../refreshPreview';
import type { SearchAction, SearchHold } from '../types';
import { CircleAlert, CirclePause } from 'lucide-react';
import {
    FaSort,
    FaFilter,
    FaClock,
    FaCodeBranch,
    FaUserCheck,
} from 'react-icons/fa';
import { Badge } from './ui/badge';
import { AdvancedCIFilters } from './AdvancedCIFilters';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Input } from './ui/input';
import type { CIStatus, FilterState } from '../types';
export type { FilterState } from '../types';

type FilterBarProps = {
    filters: FilterState;
    onFilterChange: (filters: FilterState) => void;
    onSortChange: (sort: SortOption) => void;
    onReset: () => void;
    sortOption: SortOption;
    customQueryInput: string;
    queryError?: string;
    setCustomQueryInput: (v: string) => void;
    handleSaveCustomQuery: () => void;
    handleResetCustomQuery: () => void;
    isCustomQueryActive: boolean;
    customQuery: string;
    isRefreshBusy: boolean;
    searchHold?: SearchHold;
    decideSearch: (action: SearchAction) => void;
};

export type SortOption = 'newest' | 'oldest' | 'urgent' | 'most-stale';

export type PRAgeFilter = 'all' | 'today' | 'week' | 'older';
export type ReviewStatus = 'approved' | 'changes-requested' | 'pending';
export type { CIStatus } from '../types';

export function FilterBar({
    filters,
    onFilterChange,
    onSortChange,
    onReset,
    sortOption,
    customQueryInput,
    queryError,
    setCustomQueryInput,
    handleSaveCustomQuery,
    handleResetCustomQuery,
    isCustomQueryActive,
    customQuery,
    isRefreshBusy,
    searchHold,
    decideSearch,
}: FilterBarProps) {
    const canSaveQuery =
        !isRefreshBusy &&
        !!customQueryInput.trim() &&
        customQueryInput !== customQuery;
    const handleFilterChange = (
        key: keyof FilterState,
        value: boolean | string | ReviewStatus[] | CIStatus[]
    ) => {
        const newFilters = {
            ...filters,
            [key]: value,
        };
        onFilterChange(newFilters);
    };

    const toggleCIStatus = (status: CIStatus) => {
        handleFilterChange(
            'ciStatus',
            filters.ciStatus.includes(status)
                ? filters.ciStatus.filter((s) => s !== status)
                : [...filters.ciStatus, status]
        );
    };

    return (
        <div
            data-slot="filter-bar"
            className="filter-bar-container flex w-full flex-col flex-wrap items-start justify-between gap-3 rounded-lg border border-border bg-muted p-3 text-foreground sm:flex-row sm:items-center"
        >
            <div className="flex flex-wrap items-center gap-3 sm:gap-4 min-w-0">
                <div className="flex items-center gap-1 text-foreground">
                    <FaFilter size={14} />
                    <span className="font-medium text-sm">Filters:</span>
                </div>
                {/* PR Status Filters */}
                <div className="flex flex-wrap gap-3">
                    <label
                        className="flex items-center gap-2 cursor-pointer"
                        title="Show or hide draft pull requests"
                    >
                        <Checkbox
                            checked={filters.showDrafts}
                            onChange={() =>
                                handleFilterChange(
                                    'showDrafts',
                                    !filters.showDrafts
                                )
                            }
                            aria-label="Show Drafts"
                        />
                        <span className="text-sm text-muted-foreground">
                            Drafts
                        </span>
                    </label>
                    <label
                        className="flex items-center gap-2 cursor-pointer"
                        title="Show or hide ready pull requests"
                    >
                        <Checkbox
                            checked={filters.showReady}
                            onChange={() =>
                                handleFilterChange(
                                    'showReady',
                                    !filters.showReady
                                )
                            }
                            aria-label="Show Ready"
                        />
                        <span className="text-sm text-muted-foreground">
                            Ready
                        </span>
                    </label>

                    <label
                        className="flex items-center gap-2 cursor-pointer"
                        title="Show or hide hidden pull requests"
                    >
                        <Checkbox
                            checked={filters.showHidden}
                            onChange={() =>
                                handleFilterChange(
                                    'showHidden',
                                    !filters.showHidden
                                )
                            }
                            aria-label="Show Hidden"
                        />
                        <span className="text-sm text-muted-foreground">
                            Hidden
                        </span>
                    </label>
                    <label
                        className="flex items-center gap-2 cursor-pointer"
                        title="Include pull requests you've previously reviewed that are still open (not merged or closed)"
                    >
                        <Checkbox
                            checked={filters.showReviewed}
                            onChange={() =>
                                handleFilterChange(
                                    'showReviewed',
                                    !filters.showReviewed
                                )
                            }
                            aria-label="Show Reviewed"
                        />
                        <span className="text-sm text-muted-foreground">
                            Reviewed
                        </span>
                    </label>
                </div>
                {/* PR Age Filter */}
                <div className="flex items-center gap-2">
                    <div className="flex items-center gap-1">
                        <FaClock size={14} className="text-muted-foreground" />
                        <span className="text-sm text-muted-foreground">
                            Age:
                        </span>
                    </div>
                    <select
                        className="select-left rounded border border-input bg-background py-1 pl-2 pr-6 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
                        value={filters.ageFilter}
                        onChange={(e) =>
                            handleFilterChange('ageFilter', e.target.value)
                        }
                        title="Filter by PR age"
                        name="pr-age-filter"
                        autoComplete="off"
                    >
                        <option value="all">All Time</option>
                        <option value="today">Today</option>
                        <option value="week">This Week</option>
                        <option value="older">Older</option>
                    </select>
                </div>
                {/* Reviews + CI grouped on the same row */}
                <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap min-w-0">
                    {/* Review Status Filter */}
                    <div className="flex items-center gap-2 whitespace-nowrap min-w-0">
                        <div className="flex items-center gap-1">
                            <FaUserCheck
                                size={14}
                                className="text-muted-foreground"
                            />
                            <span className="text-sm text-muted-foreground">
                                Reviews:
                            </span>
                        </div>
                        <div className="inline-flex flex-wrap items-center gap-2 shrink min-w-0">
                            {(
                                [
                                    'approved',
                                    'changes-requested',
                                    'pending',
                                ] as ReviewStatus[]
                            ).map((status) => (
                                <label
                                    key={status}
                                    className="flex items-center gap-1 cursor-pointer"
                                    title={`Show ${status.replace('-', ' ')} PRs`}
                                >
                                    <input
                                        type="checkbox"
                                        className="sr-only"
                                        checked={filters.reviewStatus.includes(
                                            status
                                        )}
                                        onChange={() => {
                                            const newStatus =
                                                filters.reviewStatus.includes(
                                                    status
                                                )
                                                    ? filters.reviewStatus.filter(
                                                          (s) => s !== status
                                                      )
                                                    : [
                                                          ...filters.reviewStatus,
                                                          status,
                                                      ];
                                            handleFilterChange(
                                                'reviewStatus',
                                                newStatus
                                            );
                                        }}
                                    />
                                    <Badge
                                        data-review-status={status}
                                        data-selected={filters.reviewStatus.includes(
                                            status
                                        )}
                                        variant={
                                            filters.reviewStatus.includes(
                                                status
                                            )
                                                ? status === 'approved'
                                                    ? 'reviewApproved'
                                                    : status ===
                                                        'changes-requested'
                                                      ? 'reviewChanges'
                                                      : 'reviewAwaiting'
                                                : 'outline'
                                        }
                                        className="rounded-md"
                                    >
                                        {status === 'approved'
                                            ? 'Approved'
                                            : status === 'changes-requested'
                                              ? 'Changes'
                                              : 'Pending'}
                                    </Badge>
                                </label>
                            ))}
                        </div>
                    </div>
                    {/* CI Status Filter */}
                    <div className="flex items-center gap-2 whitespace-nowrap min-w-0">
                        <div className="flex items-center gap-1">
                            <FaCodeBranch
                                size={14}
                                className="text-muted-foreground"
                            />
                            <span className="text-sm text-muted-foreground">
                                CI:
                            </span>
                        </div>
                        <div className="inline-flex flex-wrap items-center gap-2 shrink min-w-0">
                            {(
                                ['passing', 'failing', 'pending'] as CIStatus[]
                            ).map((status) => (
                                <label
                                    key={status}
                                    className="flex items-center gap-1 cursor-pointer"
                                    title={`Show ${status} checks`}
                                >
                                    <input
                                        type="checkbox"
                                        className="sr-only"
                                        checked={filters.ciStatus.includes(
                                            status
                                        )}
                                        onChange={() => toggleCIStatus(status)}
                                    />
                                    <Badge
                                        data-ci-status={status}
                                        data-selected={filters.ciStatus.includes(
                                            status
                                        )}
                                        variant={
                                            filters.ciStatus.includes(status)
                                                ? status === 'passing'
                                                    ? 'ciPassing'
                                                    : status === 'failing'
                                                      ? 'ciFailing'
                                                      : 'ciPending'
                                                : 'outline'
                                        }
                                        className="rounded-md"
                                    >
                                        {status.charAt(0).toUpperCase() +
                                            status.slice(1)}
                                    </Badge>
                                </label>
                            ))}
                            <AdvancedCIFilters
                                selected={filters.ciStatus}
                                onToggle={toggleCIStatus}
                            />
                        </div>
                    </div>
                </div>
            </div>
            {/* Share the controls row with the form, keeping feedback in its own row. */}
            <div className="grid grid-cols-[auto_auto_minmax(0,1fr)] items-center gap-x-[0.4rem] w-full sm:w-auto min-w-0">
                {/* Reset Filters Button */}
                <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="shrink-0"
                    onClick={onReset}
                >
                    Reset Filters
                </Button>
                <div className="relative">
                    <select
                        className="appearance-none rounded border border-input bg-background py-1 pl-3 pr-8 text-left text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
                        onChange={(e) =>
                            onSortChange(e.target.value as SortOption)
                        }
                        value={sortOption}
                        title="Sort pull requests"
                        aria-label="Sort pull requests"
                        name="sort-pull-requests"
                        autoComplete="off"
                    >
                        <option value="newest">Newest First</option>
                        <option value="oldest">Oldest First</option>
                        <option value="urgent">Most Reviewers</option>
                        <option value="most-stale">Most Stale</option>
                    </select>
                    <div className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none">
                        <FaSort size={12} className="text-muted-foreground" />
                    </div>
                </div>
                {/* Custom Query Input */}
                <form
                    className="row-span-2 grid grid-rows-subgrid min-w-0"
                    onSubmit={(event) => {
                        event.preventDefault();
                        if (!canSaveQuery) return;
                        event.currentTarget.querySelector('input')?.focus();
                        handleSaveCustomQuery();
                    }}
                >
                    <div className="flex items-center gap-2 min-w-0">
                        <Input
                            type="text"
                            className="custom-query-input min-w-[200px] text-xs"
                            placeholder="Custom GitHub PR search (e.g. is:open is:pr user:myorg)"
                            value={customQueryInput}
                            onChange={(e) =>
                                setCustomQueryInput(e.target.value)
                            }
                            aria-invalid={queryError ? true : undefined}
                            aria-describedby={
                                queryError ? 'custom-query-error' : undefined
                            }
                            aria-label="Custom GitHub search query"
                            name="custom-github-search-query"
                            autoComplete="off"
                        />
                        <Button
                            size="sm"
                            className="min-w-[48px]"
                            type="submit"
                            disabled={!canSaveQuery}
                            aria-label="Save custom search query"
                        >
                            Save
                        </Button>
                        {isCustomQueryActive && (
                            <Button
                                variant="secondary"
                                size="sm"
                                className="min-w-[48px]"
                                onClick={handleResetCustomQuery}
                                aria-label="Reset to default search"
                            >
                                Reset
                            </Button>
                        )}
                    </div>
                    {queryError && (
                        <p
                            id="custom-query-error"
                            role="alert"
                            className="mt-1 flex items-start gap-1 text-xs text-left [contain:inline-size]"
                        >
                            <CircleAlert
                                aria-hidden="true"
                                size={14}
                                className="mt-px shrink-0"
                            />
                            <span>
                                {queryError}
                                {customQueryInput === customQuery && (
                                    <span className="query-recovery block">
                                        {' '}
                                        Edit and save it or choose Reset.
                                    </span>
                                )}
                            </span>
                        </p>
                    )}
                </form>
                {searchHold && !isRefreshBusy && (
                    <div className="col-start-3 mt-1 mb-1 flex items-center gap-2 text-xs text-left [contain:inline-size] has-[.query-paused]:mt-0">
                        {searchHold.matches === undefined ? (
                            <>
                                <span
                                    role="status"
                                    className="query-paused flex items-center gap-1"
                                >
                                    <CirclePause
                                        aria-hidden="true"
                                        size={14}
                                        className="shrink-0"
                                    />
                                    Search paused.
                                </span>
                                <Button
                                    size="sm"
                                    className="search-decision h-6"
                                    disabled={customQueryInput !== customQuery}
                                    aria-label="Resume search"
                                    onClick={() => decideSearch('resume')}
                                >
                                    Resume
                                </Button>
                            </>
                        ) : (
                            <>
                                <span role="status">
                                    {searchHold.matches > SEARCH_RESULT_LIMIT
                                        ? 'GitHub found over 1,000 results. Only the first 1,000 are available.'
                                        : `GitHub found ${searchHold.matches} results.`}{' '}
                                    Loading them may take time and use much of
                                    your GitHub API quota.
                                </span>
                                <Button
                                    size="sm"
                                    className="search-decision h-6"
                                    aria-label="Continue large search"
                                    disabled={customQueryInput !== customQuery}
                                    onClick={() => decideSearch('continue')}
                                >
                                    Continue
                                </Button>
                                <Button
                                    size="sm"
                                    variant="secondary"
                                    className="h-6"
                                    aria-label="Cancel large search"
                                    onClick={() => decideSearch('pause')}
                                >
                                    Cancel
                                </Button>
                            </>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}
