/**
 * The ids of the collections of the kit. `@backstage/ui` (react-aria) throws when a row or an option that stays on
 * screen is given another id, so an id names what is shown and never its position.
 */

/** One id per item, in order; items that share a key are numbered apart. */
export function uniqueKeys<T>(items: T[], keyOf: (item: T) => string): string[] {
  const seen = new Map<string, number>();
  return items.map(item => {
    const key = keyOf(item);
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return count === 1 ? key : `${key}#${count}`;
  });
}

/** The items without those whose key an earlier one has: a list cannot offer one value twice. */
export function firstOfEach<T>(items: T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter(item => {
    const key = keyOf(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
