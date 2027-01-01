import browser from 'webextension-polyfill';
import {
    PREVIEW_PORT,
    type RefreshProgress,
    type PreviewMessage,
} from '../refreshPreview';
import type { PullRequest } from '../types';
import { state } from './state';

type Port = browser.Runtime.Port;
const subscribers = new Map<Port, number>();
let nextId = 0;
let current: RefreshPreview | undefined;
let sessionPort: string | undefined;

// Returned only with the unlock/restore response. A popup still decrypting
// its preferences when a session ends cannot connect to the next account.
export function previewPortName() {
    return (sessionPort ??= PREVIEW_PORT + crypto.randomUUID());
}

function disconnect(port: Port) {
    port.onDisconnect.removeListener(disconnect);
    subscribers.delete(port);
    if (!subscribers.size) current?.cancelBatch();
}

function send(port: Port, message: PreviewMessage) {
    try {
        port.postMessage(message);
    } catch {
        // Closing a popup can race a batch. Delivery must never fail the refresh.
        disconnect(port);
    }
}

export function connectPreview(port: Port) {
    if (!port.name.startsWith(PREVIEW_PORT)) return;
    const sender = port.sender;
    if (
        port.name !== sessionPort ||
        sender?.id !== browser.runtime.id ||
        sender.url !== browser.runtime.getURL('popup.html') ||
        (sender.frameId !== undefined && sender.frameId !== 0) ||
        state.sessionLocked ||
        !state.sessionPassword
    ) {
        port.disconnect();
        return;
    }
    port.onDisconnect.addListener(disconnect);
    subscribers.set(port, 0);
    current?.subscribe(port);
}

// A port belongs to exactly one unlocked session, even across account changes.
export function resetPreviews() {
    sessionPort = undefined;
    current?.cancelBatch();
    current = undefined;
    for (const port of subscribers.keys()) {
        disconnect(port);
        port.disconnect();
    }
}

export function isPreviewSession(name: unknown) {
    return !!sessionPort && name === sessionPort && !state.sessionLocked;
}

export function isActivePreview(id: unknown) {
    return !!current && current.id === id;
}

export function reportProgress(progress: RefreshProgress) {
    current?.update(progress);
}

export function finishPreview(committed: boolean) {
    current?.cancelBatch();
    if (current) {
        for (const port of subscribers.keys()) {
            send(port, { type: 'end', id: current.id, committed });
        }
        current = undefined;
    }
}

export function startPreview(query: string | null, isValid: () => boolean) {
    current?.cancelBatch();
    current = new RefreshPreview(query, isValid);
    for (const port of subscribers.keys()) current.subscribe(port);
    return current.add;
}

// All dashboards receive progress. Only empty dashboards collect card deltas.
class RefreshPreview {
    readonly id = ++nextId;
    private readonly cards: PullRequest[] = [];
    private readonly ids = new Set<number>();
    private timer?: ReturnType<typeof setTimeout>;

    private progress: RefreshProgress = { stage: 'search', received: 0 };
    private sequence = 0;

    constructor(
        private query: string | null,
        private isValid: () => boolean
    ) {}

    subscribe(port: Port) {
        if (!this.isValid()) return;
        subscribers.set(port, 0);
        send(port, {
            type: 'start',
            id: this.id,
            query: this.query,
            progress: this.progress,
            sequence: this.sequence,
        });
        if (this.cards.length) this.deliver(port);
    }

    add = (pr: PullRequest) => {
        if (current !== this || !this.isValid() || this.ids.has(pr.id)) return;
        this.ids.add(pr.id);
        this.cards.push(pr);
        if (this.cards.length === 1 && subscribers.size) this.flush();
        else this.schedule();
    };

    update(progress: RefreshProgress) {
        if (!this.isValid()) return;
        this.progress =
            progress.stage === 'search' && this.progress.stage === 'search'
                ? {
                      stage: 'search',
                      received: this.progress.received + progress.received,
                  }
                : progress;
        this.sequence++;
        if (progress.stage === 'finish') this.flush();
        else this.schedule();
    }

    private schedule() {
        if (!subscribers.size || this.timer !== undefined) return;
        const count =
            this.progress.stage === 'load'
                ? this.progress.completed
                : this.cards.length;
        this.timer = setTimeout(() => this.flush(), count <= 40 ? 250 : 1000);
    }

    cancelBatch() {
        clearTimeout(this.timer);
        this.timer = undefined;
    }

    private flush() {
        this.cancelBatch();
        if (!this.isValid() || current !== this) return;
        for (const port of subscribers.keys()) this.deliver(port);
    }

    private deliver(port: Port) {
        const offset = subscribers.get(port);
        if (offset === undefined) return;
        const update = {
            id: this.id,
            sequence: this.sequence,
            progress: this.progress,
        };
        if (offset === this.cards.length) {
            send(port, { type: 'progress', ...update });
            return;
        }
        subscribers.set(port, this.cards.length);
        send(port, {
            type: 'cards',
            ...update,
            offset,
            cards: this.cards.slice(offset),
        });
    }
}
