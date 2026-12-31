import browser from 'webextension-polyfill';
import { PREVIEW_PORT, type PreviewMessage } from '../refreshPreview';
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

// Only empty dashboards need a preview. Keep references to the already mapped
// cards for late subscribers, with one send cursor per live popup.
class RefreshPreview {
    readonly id = ++nextId;
    private readonly cards: PullRequest[] = [];
    private readonly ids = new Set<number>();
    private timer?: ReturnType<typeof setTimeout>;

    constructor(
        private query: string | null,
        private isValid: () => boolean
    ) {}

    subscribe(port: Port) {
        if (!this.isValid()) return;
        subscribers.set(port, 0);
        send(port, { type: 'start', id: this.id, query: this.query });
        this.deliver(port);
    }

    add = (pr: PullRequest) => {
        if (current !== this || !this.isValid() || this.ids.has(pr.id)) return;
        this.ids.add(pr.id);
        this.cards.push(pr);
        if (!subscribers.size || this.timer !== undefined) return;
        if (this.cards.length === 1) this.flush();
        else {
            // Keep early cards responsive. On long searches give the popup
            // more time between sorts, grouped layouts and paints.
            const delay = this.cards.length <= 40 ? 250 : 1000;
            this.timer = setTimeout(() => this.flush(), delay);
        }
    };

    cancelBatch() {
        clearTimeout(this.timer);
        this.timer = undefined;
    }

    private flush() {
        this.timer = undefined;
        if (!this.isValid() || current !== this) return;
        for (const port of subscribers.keys()) this.deliver(port);
    }

    private deliver(port: Port) {
        const offset = subscribers.get(port);
        if (offset === undefined || offset === this.cards.length) return;
        subscribers.set(port, this.cards.length);
        send(port, {
            type: 'cards',
            id: this.id,
            offset,
            cards: this.cards.slice(offset),
        });
    }
}
