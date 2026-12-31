import type { PullRequest } from './types';

export const PREVIEW_PORT = 'pr-tracker-refresh-preview:';
export type PreviewSubscription = { previewPort: string };

export type PreviewMessage =
    | { type: 'start'; id: number; query: string | null }
    | { type: 'cards'; id: number; offset: number; cards: PullRequest[] }
    | { type: 'end'; id: number; committed: boolean };
