import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PullRequest } from '../types';

const MAX_ARRIVALS = 6;
const reducedMotion = () =>
    matchMedia('(prefers-reduced-motion: reduce)').matches;
const cardFor = (root: HTMLElement | null, id: number) =>
    root?.querySelector<HTMLElement>(`[data-pr-id="${id}"]`);

type Exit = { pr: PullRequest; index: number; view: string };

export function usePullRequestMotion({
    pullRequests,
    visible,
    refreshedAt,
    query,
    view,
    initialLoading,
    previewing,
    showHidden,
    toggleHide,
}: {
    pullRequests?: PullRequest[];
    visible: PullRequest[];
    refreshedAt?: string;
    query: string;
    view: string;
    initialLoading: boolean;
    previewing: boolean;
    showHidden: boolean;
    toggleHide: (id: number) => void;
}) {
    const results = useRef<HTMLDivElement>(null);
    const snapshot = useRef<{
        seenIds: Set<number>;
        refreshedAt?: string;
        query: string;
    } | null>(null);
    const [exits, setExits] = useState<Exit[]>([]);
    const observedExits = useRef(new WeakSet<Animation>());

    useLayoutEffect(() => {
        const root = results.current;
        if (!root || initialLoading) return;
        const firstReveal = !root.classList.contains('pr-results-reveal');
        if (firstReveal && visible.length > 0)
            root.classList.add('pr-results-reveal');

        // The first reveal is shared with cached cards. Never treat a batch
        // or its reconciliation as a new-PR discovery.
        if (previewing) {
            snapshot.current = null;
            return;
        }
        const previous = snapshot.current;
        if (!pullRequests || (previous && previous.refreshedAt === refreshedAt))
            return;
        const ids = new Set(pullRequests.map((pr) => pr.id));
        const seenIds = previous?.seenIds ?? new Set<number>();
        const arrivals = [...ids].filter((id) => !seenIds.has(id));
        for (const id of ids) seenIds.add(id);
        snapshot.current = { seenIds, refreshedAt, query };
        if (
            !previous ||
            !refreshedAt ||
            previous.query !== query ||
            firstReveal ||
            reducedMotion()
        )
            return;

        if (
            arrivals.length === 0 ||
            arrivals.length > MAX_ARRIVALS ||
            root
                .getAnimations()
                .some(
                    (item) =>
                        (item as CSSAnimation).animationName === 'pr-results-in'
                )
        )
            return;
        // Measure only candidate cards, before applying any animations.
        const cards = arrivals
            .map((id) => cardFor(root, id))
            .filter((card) => {
                const bounds = card?.getBoundingClientRect();
                return (
                    bounds &&
                    bounds.bottom > 0 &&
                    bounds.top < window.innerHeight
                );
            });
        for (const card of cards) {
            if (!card) continue;
            card.classList.add('pr-card-arriving');
            const animation = card
                .getAnimations()
                .find(
                    (item) =>
                        (item as CSSAnimation).animationName === 'pr-results-in'
                );
            const finish = () => card.classList.remove('pr-card-arriving');
            if (animation) void animation.finished.then(finish, finish);
            else finish();
        }
    }, [initialLoading, previewing, pullRequests, query, refreshedAt, visible]);

    const { displayed, exitingIds } = useMemo(() => {
        const exitingIds = new Set<number>();
        if (exits.length === 0) return { displayed: visible, exitingIds };
        const visibleIds = new Set(visible.map(({ id }) => id));
        const displayed = [...visible];
        for (const exit of [...exits].sort((a, b) => a.index - b.index)) {
            if (exit.view !== view || visibleIds.has(exit.pr.id)) continue;
            displayed.splice(exit.index, 0, exit.pr);
            exitingIds.add(exit.pr.id);
        }
        return { displayed, exitingIds };
    }, [exits, view, visible]);

    useLayoutEffect(() => {
        for (const exit of exits) {
            const card = exitingIds.has(exit.pr.id)
                ? cardFor(results.current, exit.pr.id)
                : undefined;
            const animation = card
                ?.getAnimations()
                .find(
                    (item) =>
                        (item as CSSAnimation).animationName === 'pr-card-out'
                );
            const finish = () =>
                setExits((items) =>
                    items.includes(exit)
                        ? items.filter((item) => item !== exit)
                        : items
                );
            if (!animation) finish();
            else if (!observedExits.current.has(animation)) {
                observedExits.current.add(animation);
                void animation.finished.then(finish, finish);
            }
        }
    }, [exits, exitingIds]);

    function toggleCard(id: number) {
        if (exitingIds.has(id)) return;
        const index = displayed.findIndex((pr) => pr.id === id);
        const pr = displayed[index];
        if (!pr) return;
        if (!pr.hidden && !showHidden && !reducedMotion()) {
            setExits((items) => [...items, { pr, index, view }]);
        }
        toggleHide(id);
    }

    // Cards can stay memoised as the list grows. Resolve the index and
    // visibility against the latest committed render when the user clicks.
    const latestToggle = useRef(toggleCard);
    useLayoutEffect(() => {
        latestToggle.current = toggleCard;
    });
    const onToggle = useCallback((id: number) => latestToggle.current(id), []);

    return { results, displayed, exitingIds, toggleCard: onToggle };
}
