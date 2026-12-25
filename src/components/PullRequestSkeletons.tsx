import { Skeleton } from './ui/skeleton';

export function PullRequestSkeletons({ rows = 3 }: { rows?: number }) {
    return (
        <div role="status">
            <span className="sr-only">Loading pull requests…</span>
            <div
                aria-hidden="true"
                className="pr-loading container mx-auto space-y-3"
            >
                {Array.from({ length: rows }, (_, row) => (
                    <div
                        key={row}
                        className="pr-card-accent rounded-lg border border-border p-4"
                    >
                        <div className="flex justify-between gap-4">
                            <div className="min-w-0 flex-1">
                                <div className="mb-2 flex h-6 items-center gap-2">
                                    <Skeleton className="pr-loading-shape h-4 w-24 animate-none" />
                                    <Skeleton className="pr-loading-shape size-5 animate-none" />
                                    <Skeleton className="pr-loading-shape h-3 w-12 animate-none" />
                                </div>
                                <Skeleton className="pr-loading-shape mb-1 h-5 w-3/4 animate-none" />
                            </div>
                            <div className="flex shrink-0 gap-2">
                                <Skeleton className="pr-loading-shape h-5 w-16 animate-none" />
                                <Skeleton className="pr-loading-shape h-5 w-20 animate-none" />
                            </div>
                        </div>
                        <div className="mt-3 flex justify-between">
                            <div className="flex items-center -space-x-1">
                                <Skeleton className="pr-loading-shape size-6 animate-none rounded-full border border-card" />
                                <Skeleton className="pr-loading-shape size-6 animate-none rounded-full border border-card" />
                                <Skeleton className="pr-loading-shape ml-2 h-3 w-24 animate-none" />
                            </div>
                            <Skeleton className="pr-loading-shape size-6 animate-none rounded-full" />
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
}
