import type { PullRequest } from './types';

export const PREVIEW_PORT = 'pr-tracker-refresh-preview:';
export type PreviewSubscription = { previewPort: string };

export const LARGE_SEARCH_THRESHOLD = 100;
export const SEARCH_RESULT_LIMIT = 1000;

export type RefreshProgress =
    | { stage: 'search'; received: number }
    | { stage: 'load'; completed: number; total: number }
    | { stage: 'finish' };

type ProgressUpdate = { sequence: number; progress: RefreshProgress };

export type PreviewMessage =
    | ({ type: 'start'; id: number; query: string | null } & ProgressUpdate)
    | ({ type: 'progress'; id: number } & ProgressUpdate)
    | ({
          type: 'cards';
          id: number;
          offset: number;
          cards: PullRequest[];
      } & ProgressUpdate)
    | { type: 'end'; id: number; committed: boolean };
