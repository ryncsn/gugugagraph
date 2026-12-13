/**
 * Fast, deterministic PRNG (Mulberry32) so every algorithm receives the exact
 * same workload stream and results are 100% reproducible across runs.
 */
export class SeededRng {
  private state: number;

  constructor(seed = 0x9e3779b9) {
    this.state = seed >>> 0;
  }

  /** Returns float in [0, 1) */
  next(): number {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Returns integer in [0, maxExclusive) */
  int(maxExclusive: number): number {
    return Math.floor(this.next() * maxExclusive);
  }
}

/**
 * Exact discrete Zipfian distribution sampler using binary search over precomputed CDF.
 * Matches `fio --random_distribution=zipf:theta` semantics cleanly for arbitrary N and theta.
 */
export class ZipfSampler {
  private readonly cdf: Float64Array;
  private readonly n: number;

  constructor(n: number, theta: number) {
    this.n = Math.max(1, n);
    this.cdf = new Float64Array(this.n);
    const s = Math.max(0.01, theta);
    let sum = 0;
    for (let i = 1; i <= this.n; i++) {
      sum += 1 / Math.pow(i, s);
      this.cdf[i - 1] = sum;
    }
    for (let i = 0; i < this.n; i++) {
      this.cdf[i] /= sum;
    }
    this.cdf[this.n - 1] = 1.0;
  }

  /** Returns 0-indexed rank in [0, n-1], where 0 is hottest */
  sample(rng: SeededRng): number {
    const u = rng.next();
    let lo = 0;
    let hi = this.n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.cdf[mid] < u) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }
}
