import { SUITE_THEME } from '@gcp-backstage/backstage-plugin-gcp-core-common';

/**
 * Theme tokens of the suite (SUITE §8). Type and shape follow the `@backstage/ui` tokens of the running app, with the
 * former values as fallbacks; colours stay the brand palette of the suite. Components read `--gcp-suite-*` first, so
 * an adopter can still re-theme them without forking.
 */
export const gcpSuiteTokens = {
  ...SUITE_THEME,
  fontFamily: 'var(--bui-font-regular, Roboto, "Helvetica Neue", Arial, sans-serif)',
  monoFontFamily: 'var(--bui-font-monospace, "Roboto Mono", monospace)',
  radius: 'var(--bui-radius-3, 8px)',
} as const;

/** Red/amber/green status plus grey for unknown. */
export type RagStatus = 'red' | 'amber' | 'green' | 'grey';

/** Reads a suite CSS variable with a fallback, so hosts can re-theme. */
export const cssVar = (name: string, fallback: string) => `var(--gcp-suite-${name}, ${fallback})`;
