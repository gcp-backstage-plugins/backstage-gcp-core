/**
 * WCAG 2.x AA (4.5:1 for small text, https://www.w3.org/TR/WCAG22/#contrast-minimum) of the colour pairs the chips
 * and the shadow badge use, measured on the values of the `@backstage/ui` style sheet in both themes: a library
 * upgrade that weakens a pair fails here.
 */
// This test runs in Node and reads the library style sheet: it is not part of the web bundle.
/* eslint-disable no-restricted-imports */
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
/* eslint-enable no-restricted-imports */
import { statusTones } from './tones';

// Read from disk: the Jest preset replaces imported style sheets with a stub.
const css = readFileSync(join(dirname(require.resolve('@backstage/ui/package.json')), 'dist/css/styles.css'), 'utf8');

/** Custom properties of one theme: every rule whose selector names it, in file order. */
function tokens(mode: 'light' | 'dark'): Map<string, string> {
  const found = new Map<string, string>();
  // test: mode is one of two literals
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  const blocks = css.matchAll(new RegExp(`\\[data-theme-mode=['"]?${mode}['"]?\\][^{}]*\\{([^{}]*)\\}`, 'g'));
  for (const [, body] of blocks) {
    for (const [, name, value] of body.matchAll(/(--bui-[\w-]+):\s*([^;]+);/g)) found.set(name, value.trim());
  }
  return found;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

describe.each(['light', 'dark'] as const)('status colours on the %s theme', mode => {
  const theme = tokens(mode);
  const resolve = (name: string): string => {
    const value = theme.get(name) ?? tokens('light').get(name);
    if (!value) throw new Error(`token ${name} is not in the style sheet`);
    const alias = /^var\((--bui-[\w-]+)\)$/.exec(value);
    if (alias) return resolve(alias[1]);
    if (value === '#000' || value === '#fff') return `#${value[1].repeat(6)}`;
    if (!/^#[0-9a-f]{6}$/i.test(value)) throw new Error(`token ${name} is not a hex colour: ${value}`);
    return value;
  };

  const ratio = (fg: string, bg: string) => {
    const [hi, lo] = [luminance(resolve(fg)), luminance(resolve(bg))].sort((a, b) => b - a);
    return (hi + 0.05) / (lo + 0.05);
  };

  it('the text of a card reaches 4.5:1 (the kit writes it in the primary colour)', () => {
    expect(ratio('--bui-fg-primary', '--bui-bg-neutral-1')).toBeGreaterThanOrEqual(4.5);
  });

  it.each(Object.entries(statusTones))('%s text reaches 4.5:1 on its background', (status, tone) => {
    const measured = ratio(tone.fg, tone.bg);
    expect({
      status,
      measured: measured >= 4.5 ? 'AA' : measured.toFixed(2),
    }).toEqual({ status, measured: 'AA' });
  });
});
