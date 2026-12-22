/**
 * Time measures for the cost tests of the helpers (adapted from gcp-core-common's timing.testUtils.ts, which -node cannot import from
 * the -common source: `bestOf` and the bound are the same, `growth` here keeps the smallest ratio of several attempts),
 * built to hold on a shared CI runner: a busy machine slows some
 * runs, never all of them, so every figure is the best of several runs after a warm-up, and the linearity check compares
 * two sizes measured side by side (interleaved) instead of one size against an absolute number of milliseconds.
 */

/** Milliseconds `fn` takes: the best of `runs` runs after one warm-up run. */
export function bestOf(fn: () => void, runs = 5): number {
  fn();
  let best = Infinity;
  for (let run = 0; run < runs; run++) {
    const start = performance.now();
    fn();
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

/** The smallest time the small size is measured over: below it, timer resolution and noise decide the ratio. */
const MIN_MS = 20;

/** Bound of `growth` for a linear cost: well above 4 (noise, memory effects), well below 16 (quadratic). */
export const LINEAR_GROWTH_MAX = 9;

/**
 * How much slower `run` gets when its input grows four times: time(make(4n)) / time(make(n)), each the best of `runs`
 * interleaved runs, each run repeated as often as the small size needs to last MIN_MS. A linear cost gives about 4, a
 * quadratic one about 16 (more once the quadratic part dominates): LINEAR_GROWTH_MAX sits between them.
 */
function growthOnce<T>(make: (n: number) => T, run: (input: T) => void, n: number, runs: number): number {
  const small = make(n);
  const large = make(4 * n);
  run(small);
  run(large);
  const timeOf = (input: T, reps: number) => {
    const start = performance.now();
    for (let i = 0; i < reps; i++) run(input);
    return performance.now() - start;
  };
  let reps = 1;
  while (reps < 1 << 16 && timeOf(small, reps) < MIN_MS) reps *= 2;
  let bestSmall = Infinity;
  let bestLarge = Infinity;
  for (let i = 0; i < runs; i++) {
    bestSmall = Math.min(bestSmall, timeOf(small, reps));
    bestLarge = Math.min(bestLarge, timeOf(large, reps));
  }
  return bestLarge / bestSmall;
}

/**
 * `growthOnce` repeated `attempts` times, the smallest ratio kept: a loaded runner (CPUs shared with other jobs) can
 * deschedule a whole measurement and skew one ratio far above the real one, but never lowers a real quadratic cost
 * (every attempt of a quadratic path gives about 16), so the smallest of a few attempts is the fair one.
 */
export function growth<T>(make: (n: number) => T, run: (input: T) => void, n: number, runs = 5, attempts = 4): number {
  let best = Infinity;
  for (let attempt = 0; attempt < attempts && best >= LINEAR_GROWTH_MAX; attempt++) best = Math.min(best, growthOnce(make, run, n, runs));
  return best;
}

/** `unit` repeated to exactly `n` characters. */
export const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
