import { useEffect, useState } from 'react';
import browser from 'webextension-polyfill';
import type { PreviewMessage, RefreshProgress } from '../refreshPreview';
import type { PullRequest } from '../types';

type Preview = {
    id: number;
    query: string | null;
    progress: RefreshProgress;
    getCards: () => PullRequest[];
};

// Revisions are scoped to this connection. A worker restart or lock closes
// the port, so a new session never inherits this connection's queued events.
export function subscribeToPreview(
    port: browser.Runtime.Port,
    publish: (preview: Preview | null) => void,
    reconcile: () => Promise<void>
) {
    let active = true;
    let revision = 0;
    let preview: {
        id: number;
        query: string | null;
        sequence: number;
        progress: RefreshProgress;
        cards: PullRequest[];
    } | null = null;

    // Append each delta once. Each render sees an immutable prefix even if
    // another message arrives before React reads it.
    const update = () => {
        if (!preview) return;
        const { id, query, cards, progress } = preview;
        const length = cards.length;
        publish({
            id,
            query,
            progress,
            getCards: () => cards.slice(0, length),
        });
    };

    const receive = (value: unknown) => {
        const message = value as PreviewMessage;
        if (!active || !message || !Number.isSafeInteger(message.id)) return;
        if (message.type === 'start' && message.id > revision) {
            revision = message.id;
            preview = {
                id: revision,
                query: message.query,
                sequence: message.sequence,
                progress: message.progress,
                cards: [],
            };
            update();
        } else if (
            message.type === 'end' &&
            (message.id > revision || (message.id === revision && preview))
        ) {
            revision = message.id;
            const previous = preview;
            preview = null;
            if (
                message.committed &&
                previous?.id === revision &&
                previous.cards.length
            ) {
                // The storage event can still be decrypting the final list.
                // Keep the last frame until it has had a chance to replace it.
                void reconcile().finally(() => {
                    if (active && revision === message.id) publish(null);
                });
            } else publish(null);
        } else if (
            message.type === 'progress' &&
            preview?.id === message.id &&
            message.sequence > preview.sequence
        ) {
            preview.progress = message.progress;
            preview.sequence = message.sequence;
            update();
        } else if (
            message.type === 'cards' &&
            preview?.id === message.id &&
            Array.isArray(message.cards) &&
            message.cards.length &&
            message.offset === preview.cards.length
        ) {
            if (message.sequence > preview.sequence) {
                preview.progress = message.progress;
                preview.sequence = message.sequence;
            }
            preview.cards.push(...message.cards);
            update();
        }
    };

    const close = () => {
        active = false;
        preview = null;
        port.onMessage.removeListener(receive);
        port.onDisconnect.removeListener(close);
        publish(null);
    };
    port.onMessage.addListener(receive);
    port.onDisconnect.addListener(close);
    return () => {
        if (!active) return;
        close();
        port.disconnect();
    };
}

export function useRefreshPreview(
    name: string | undefined,
    reconcile: () => Promise<void>
) {
    const [preview, setPreview] = useState<Preview | null>(null);
    useEffect(() => {
        if (!name) return;
        try {
            const port = browser.runtime.connect({ name });
            return subscribeToPreview(port, setPreview, reconcile);
        } catch {
            // A restarting worker may be unavailable. Storage still owns the result.
            setPreview(null);
        }
    }, [name, reconcile]);
    return name ? preview : null;
}
