import { afterEach, expect, it, vi } from 'vitest';
import type browser from 'webextension-polyfill';
import { subscribeToPreview } from '../../src/hooks/useRefreshPreview';
import {
    connectPreview,
    previewPortName,
    resetPreviews,
    startPreview,
} from '../../src/background/refreshPreview';
import { state } from '../../src/background/state';
import type { PullRequest } from '../../src/types';

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {
            id: 'extension',
            getURL: (path: string) => 'moz-extension://uuid/' + path,
        },
    },
}));

afterEach(() => {
    resetPreviews();
    state.sessionPassword = null;
});

function connection() {
    const port = {
        name: previewPortName(),
        sender: {
            id: 'extension',
            url: 'moz-extension://uuid/popup.html',
            frameId: 0,
        },
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
        onDisconnect: { addListener: vi.fn(), removeListener: vi.fn() },
        disconnect: vi.fn(),
        postMessage: vi.fn(),
    };
    return { port, runtime: port as unknown as browser.Runtime.Port };
}

it.each([
    { id: 'unrelated' },
    { url: 'moz-extension://uuid/options.html' },
    { url: 'https://example.org/popup.html' },
    { frameId: 2 },
])('rejects an unrelated sender %o', (sender) => {
    state.sessionPassword = 'fixture';
    const { port, runtime } = connection();
    Object.assign(port.sender, sender);
    connectPreview(runtime);
    startPreview(null, () => true);
    expect(port.disconnect).toHaveBeenCalledOnce();
    expect(port.postMessage).not.toHaveBeenCalled();
    expect(port.onDisconnect.addListener).not.toHaveBeenCalled();
});

it('rejects a delayed connection after the next unlock even if the password is reused', () => {
    state.sessionPassword = 'fixture';
    const stale = connection();
    resetPreviews();
    const current = connection();
    expect(current.port.name).not.toBe(stale.port.name);
    connectPreview(stale.runtime);
    connectPreview(current.runtime);
    startPreview(null, () => true);
    expect(stale.port.disconnect).toHaveBeenCalledOnce();
    expect(stale.port.postMessage).not.toHaveBeenCalled();
    expect(current.port.postMessage).toHaveBeenCalledOnce();
});

it('rejects a popup without an unlocked password and tolerates a port closing during delivery', () => {
    const denied = connection();
    connectPreview(denied.runtime);
    expect(denied.port.disconnect).toHaveBeenCalledOnce();

    state.sessionPassword = 'fixture';
    const { port, runtime } = connection();
    connectPreview(runtime);
    const send = startPreview(null, () => true);
    port.postMessage.mockImplementationOnce(() => {
        throw new Error('disconnected');
    });
    send({ id: 1 } as PullRequest);
    expect(port.onDisconnect.removeListener).toHaveBeenCalledOnce();
    startPreview(null, () => true);
    expect(port.postMessage).toHaveBeenCalledTimes(2);
});

function receiver() {
    const { port, runtime } = connection();
    const publish = vi.fn();
    const committed = Promise.withResolvers<void>();
    const reload = vi.fn(() => committed.promise);
    const cleanup = subscribeToPreview(runtime, publish, reload);
    const receive = port.onMessage.addListener.mock.calls[0][0];
    const disconnect = port.onDisconnect.addListener.mock.calls[0][0];
    const start = (id: number, query: string | null = null) =>
        receive({
            type: 'start',
            id,
            query,
            sequence: 0,
            progress: { stage: 'search', received: 0 },
        });
    const cards = (id: number, offset: number, pr: number) =>
        receive({ type: 'cards', id, offset, cards: [{ id: pr }] });
    const end = (id: number, success: boolean) =>
        receive({ type: 'end', id, committed: success });
    const latest = () => publish.mock.lastCall?.[0];
    return {
        port,
        publish,
        committed,
        reload,
        cleanup,
        disconnect,
        start,
        receive,
        cards,
        end,
        latest,
    };
}

it('ignores duplicate, out-of-order and superseded batches and late terminal events', () => {
    const { start, cards, end, publish, latest, reload } = receiver();
    start(1, 'a');
    cards(1, 0, 10);
    start(2, 'b');
    start(3, 'a');
    start(2, 'b');
    cards(3, 1, 50);
    cards(3, 0, 30);
    const firstFrame = latest();
    cards(1, 1, 11);
    cards(3, 0, 31);
    cards(3, 1, 32);
    end(2, true);
    expect(latest()).toMatchObject({ id: 3, query: 'a' });
    expect(firstFrame.getCards()).toEqual([{ id: 30 }]);
    expect(latest().getCards()).toEqual([{ id: 30 }, { id: 32 }]);
    expect(publish).toHaveBeenCalledTimes(6);
    end(3, false);
    start(3, 'a');
    cards(3, 2, 33);
    expect(latest()).toBeNull();
    expect(reload).not.toHaveBeenCalled();
});

it.each([false, true])(
    'keeps the last frame through decryption (replaced = %s)',
    async (replaced) => {
        const { start, cards, end, latest, committed, reload } = receiver();
        start(1);
        cards(1, 0, 42);
        end(1, true);
        end(1, true);
        expect(reload).toHaveBeenCalledOnce();
        expect(latest().getCards()).toEqual([{ id: 42 }]);
        if (replaced) {
            start(2, 'another');
            cards(2, 0, 45);
        }
        committed.resolve();
        await committed.promise;
        if (replaced) expect(latest().getCards()).toEqual([{ id: 45 }]);
        else expect(latest()).toBeNull();
    }
);

it('drops queued events and the preview on worker disconnect or popup cleanup', () => {
    const original = receiver();
    original.start(5);
    original.cards(5, 0, 42);
    original.disconnect();
    original.cards(5, 1, 43);
    original.start(6);
    expect(original.latest()).toBeNull();
    expect(original.port.onMessage.removeListener).toHaveBeenCalledOnce();
    expect(original.port.onDisconnect.removeListener).toHaveBeenCalledOnce();

    const fresh = receiver();
    fresh.start(1);
    fresh.cards(1, 0, 77);
    expect(fresh.latest().getCards()).toEqual([{ id: 77 }]);
    fresh.cleanup();
    expect(fresh.latest()).toBeNull();
    expect(fresh.port.disconnect).toHaveBeenCalledOnce();
});

it('ignores stale progress sequences, other jobs and updates after terminal messages', () => {
    const { receive, latest, start, end } = receiver();
    const progress = (id: number, sequence: number) =>
        receive({
            type: 'progress',
            id,
            sequence,
            progress: { stage: 'load', completed: sequence, total: 10 },
        });
    start(1);
    progress(1, 5);
    progress(1, 2);
    expect(latest().progress.completed).toBe(5);
    start(2);
    progress(1, 6);
    expect(latest().progress.stage).toBe('search');
    end(2, false);
    progress(2, 7);
    expect(latest()).toBeNull();
});
