import type { RagStatus } from './theme';

/**
 * The `@backstage/ui` colour pair of each status: a text token made to be read on its background token, in both
 * themes. `theme.contrast.test.ts` measures every pair.
 */
export const statusTones: Record<RagStatus, { fg: string; bg: string }> = {
  red: { fg: '--bui-negative-fg-subdued', bg: '--bui-negative-bg-subdued' },
  amber: { fg: '--bui-warning-fg-subdued', bg: '--bui-warning-bg-subdued' },
  green: { fg: '--bui-positive-fg-subdued', bg: '--bui-positive-bg-subdued' },
  grey: { fg: '--bui-fg-primary', bg: '--bui-bg-neutral-2' },
};

/** The word of each status, for what would otherwise be said by its colour only. */
export const statusLabels: Record<RagStatus, string> = {
  red: 'Red',
  amber: 'Amber',
  green: 'Green',
  grey: 'Unknown',
};
