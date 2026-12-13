import type { LinuxMmOps, ShadowEntry } from '../../mm';
import {
  lru_gen_from_seq,
  lru_hist_from_seq,
  lru_refs_is_workingset,
  lru_tier_from_refs,
  lruvec_type_size,
} from '../mglru_fg/mm_inline';
import {
  createFgLruvec,
  LRU_GEN_ANON,
  LRU_GEN_FILE,
  LRU_REFS_PROTECTED,
  LRU_REFS_REFERENCED,
  MAX_NR_TIERS,
  MIN_NR_GENS,
  MIN_SWAPPINESS,
  SWAPPINESS_ANON_ONLY,
  type FgFolio,
  type FgLruvec,
  type FgPolicyState,
  type LruGenType,
} from '../mglru_fg/state';

/**
 * Linux MGLRU-FGRD (refault-distance RFC `61e848965d00` + refinements)
 * — layered cleanly as a `mm/workingset.c` + stall-aging patch on top of `mglru_fg/`.
 *
 * Key mechanisms:
 * 1. Eviction-timestamp Refault Distance (`lruvec->evictions`, advanced ONLY on eviction).
 * 2. Matched competing cold-tail (`lru_gen_tail_size()` sums `FILE + ANON` under the same
 *    `!file || swap_enabled` guard as `total`, matching the shared `lruvec->evictions` clock).
 * 3. Two-tier cold-tail activation (without `lru_gen_in_fault()` gate, covering both FD `read()`
 *    and `mmap()` refaults):
 *    - `distance < tail`: restores prior `refs` (`min(refs, LRU_REFS_PROTECTED)`).
 *    - `distance < tail / MIN_NR_GENS || lru_refs_is_workingset(refs)`: sets `PG_active` into the
 *      young half (`max_seq - 1` / `max_seq`). Outer-tail 1-ref pages climb gently instead of
 *      leapfrogging genuinely hotter pages.
 *    - `tail <= distance <= total`: increments `lrugen->stalled_refaults[type]` so `lru_gen_stalled()`
 *      detects cold-tail contraction stalls (e.g. `64M -> 72M` shift) while ignoring long scans (`d > total`).
 * 4. Non-recent refaults that still fit in memory (`!recent && distance <= total`) feed the global
 *    EMA (`avg_total` + `avg_refaulted`) so PID & swap balance detect working-set shifts across gens.
 */

/** Packed XArray shadow entry produced by `mm/workingset.c: lru_gen_eviction()` (RD patch). */
export interface FgRdShadowPayload {
  eviction: number;
  refs: number;
  type: LruGenType;
}

/** Extended `struct lruvec` (`evictions`, `stalled_refaults`, and RD telemetry) for `MglruFgRdPolicy`. */
export interface FgRdLruvec extends FgLruvec {
  /** `lruvec->evictions` (`17a88c294e73`): monotonic counter advanced ONLY on eviction. */
  evictions: number;
  /** Blocked in-RAM refaults (`tail <= distance <= total`), cleared on seq advance. */
  stalled_refaults: [number, number];
  rdActivations: number;
  rdGentleRestores: number;
  rdThrashAges: number;
  rdNonRecentFeedback: number;
  rdStaleRejected: number;
  lastRefaultDistance: number | null;
  lastRefaultTail: number | null;
  lastRefaultActivated: boolean;
  lastRefaultRestored: boolean;
}

export interface FgRdRefaultResult {
  isRefault: boolean;
  activated: boolean;
  gentleRestored: boolean;
  stalled: boolean;
  recent: boolean;
  distance: number;
  tail: number;
}

/** Mimics `mm/vmscan.c: lru_gen_init_lruvec()` + RD `lruvec->evictions` / `stalled_refaults` hooks. */
export function createFgRdLruvec(): FgRdLruvec {
  const lv: FgRdLruvec = {
    ...createFgLruvec(),
    evictions: 0,
    stalled_refaults: [0, 0],
    rdActivations: 0,
    rdGentleRestores: 0,
    rdThrashAges: 0,
    rdNonRecentFeedback: 0,
    rdStaleRejected: 0,
    lastRefaultDistance: null,
    lastRefaultTail: null,
    lastRefaultActivated: false,
    lastRefaultRestored: false,
  };
  lv.rdHooks = {
    onSeqAdvance: (type) => {
      lv.stalled_refaults[type] = 0;
    },
    isStalled: (swappiness, mm) => lru_gen_stalled(lv, swappiness, mm),
    onStallAge: () => {
      lv.rdThrashAges++;
    },
  };
  return lv;
}

/** Exact `mm/workingset.c: lru_eviction()` (`17a88c294e73`): `atomic_long_fetch_add_relaxed(nr_pages, &lruvec->evictions)`. */
export function lru_eviction(lruvec: FgRdLruvec, nrPages = 1): number {
  const eviction = lruvec.evictions;
  lruvec.evictions += nrPages;
  return eviction;
}

/** Exact `mm/workingset.c: lru_distance()` (`17a88c294e73`): `lruvec->evictions - shadow.eviction`. */
function lru_distance(lruvec: FgRdLruvec, eviction: number): number {
  return Math.max(0, lruvec.evictions - eviction);
}

/** Exact `mm/workingset.c: lru_gen_eviction()` (`17a88c294e73`): packs eviction timestamp + refs & updates `evicted[hist]`. */
export function lru_gen_eviction(lruvec: FgRdLruvec, folio: FgFolio): FgRdShadowPayload {
  const type = folio.lruState.type;
  const refs = folio.lruState.refs;
  const tier = lru_tier_from_refs(refs);
  const hist = lru_hist_from_seq(lruvec.min_seq[type]);
  const eviction = lru_eviction(lruvec, 1);

  lruvec.evicted[type][hist][tier]++;
  return { eviction, refs, type };
}

/** Exact `mm/workingset.c: lru_gen_test_recent()` (`17a88c294e73`): `distance <= sum(evicted[hist][type][*])`. */
export function lru_gen_test_recent(
  lruvec: FgRdLruvec,
  type: LruGenType,
  distance: number
): boolean {
  const hist = lru_hist_from_seq(lruvec.min_seq[type]);
  let recent = 0;
  for (let tier = 0; tier < MAX_NR_TIERS; tier++) {
    recent += lruvec.evicted[type][hist][tier];
  }
  return distance <= recent;
}

/** Per-type cold-tail size (`seq = min_seq[type] .. max_seq - MIN_NR_GENS`). */
export function lru_gen_type_tail_size(lruvec: FgRdLruvec, type: LruGenType): number {
  const minSeq = lruvec.min_seq[type];
  const endSeq = lruvec.max_seq - MIN_NR_GENS;
  let total = 0;
  for (let seq = minSeq; seq <= endSeq; seq++) {
    total += Math.max(0, lruvec.nr_pages[type][lru_gen_from_seq(seq)]);
  }
  return total;
}

/** Competing cold-tail size (`mm/workingset.c: lru_gen_tail_size()`). */
export function lru_gen_tail_size(
  lruvec: FgRdLruvec,
  type: LruGenType,
  swappiness: number
): number {
  let tail = lru_gen_type_tail_size(lruvec, LRU_GEN_FILE);
  if (type === LRU_GEN_ANON || swappiness > MIN_SWAPPINESS) {
    tail += lru_gen_type_tail_size(lruvec, LRU_GEN_ANON);
  }
  return tail;
}

/**
 * RD Stall Detector (`mm/vmscan.c: lru_gen_stalled()`):
 * Triggers aging once blocked in-RAM refaults (`tail <= distance <= total`) exceed the
 * `MIN_NR_GENS` young-gen mass (ski-rental threshold) to break cold-tail contraction stalls.
 */
export function lru_gen_stalled(
  lruvec: FgRdLruvec,
  swappiness: number,
  mm: LinuxMmOps<FgPolicyState>
): boolean {
  for (const type of [LRU_GEN_ANON, LRU_GEN_FILE] as LruGenType[]) {
    if (type === LRU_GEN_ANON && swappiness <= MIN_SWAPPINESS) continue;
    if (type === LRU_GEN_FILE && swappiness >= SWAPPINESS_ANON_ONLY) continue;
    if (lruvec_type_size(mm, type) === 0) continue;

    const startSeq = Math.max(lruvec.min_seq[type], lruvec.max_seq - MIN_NR_GENS + 1);
    let young = 0;
    for (let seq = startSeq; seq <= lruvec.max_seq; seq++) {
      young += Math.max(0, lruvec.nr_pages[type][lru_gen_from_seq(seq)]);
    }
    if (young > 0 && lruvec.stalled_refaults[type] > young) {
      return true;
    }
  }
  return false;
}

/** Improved `mm/workingset.c: lru_gen_refault()` (on top of `17a88c294e73` + `61e848965d00`). */
export function lru_gen_refault(
  lruvec: FgRdLruvec,
  folio: FgFolio,
  shadow: ShadowEntry<FgRdShadowPayload> | undefined,
  mm: LinuxMmOps<FgPolicyState>
): FgRdRefaultResult {
  if (!shadow) {
    return {
      isRefault: false,
      activated: false,
      gentleRestored: false,
      stalled: false,
      recent: false,
      distance: 0,
      tail: 0,
    };
  }

  const type = folio.lruState.type;
  const hist = lru_hist_from_seq(lruvec.min_seq[type]);
  const distance = lru_distance(lruvec, shadow.payload.eviction);
  const recent = lru_gen_test_recent(lruvec, type, distance);
  const tail = lru_gen_tail_size(lruvec, type, mm.swappiness);

  let total = lruvec_type_size(mm, LRU_GEN_FILE);
  if (type === LRU_GEN_ANON || mm.swappiness > MIN_SWAPPINESS) {
    total += lruvec_type_size(mm, LRU_GEN_ANON);
  }

  lruvec.lastRefaultDistance = distance;
  lruvec.lastRefaultTail = tail;
  lruvec.lastRefaultActivated = false;
  lruvec.lastRefaultRestored = false;

  if (!recent && distance > total) {
    lruvec.rdStaleRejected++;
    return {
      isRefault: false,
      activated: false,
      gentleRestored: false,
      stalled: false,
      recent: false,
      distance,
      tail,
    };
  }

  const refs = shadow.payload.refs;
  const tier = lru_tier_from_refs(refs);
  mm.recordRefault();

  let activated = false;
  let gentleRestored = false;
  let stalled = false;
  if (distance < tail) {
    const restored = Math.min(refs, LRU_REFS_PROTECTED);
    folio.lruState.refs = restored;
    if (distance < Math.floor(tail / MIN_NR_GENS) || lru_refs_is_workingset(refs)) {
      folio.lruState.activeHint = true;
      lruvec.rdActivations++;
      lruvec.lastRefaultActivated = true;
      activated = true;
    } else if (restored > 0) {
      lruvec.rdGentleRestores++;
      lruvec.lastRefaultRestored = true;
      gentleRestored = true;
    }
  } else if (distance <= total) {
    if (distance > tail && refs >= LRU_REFS_REFERENCED) {
      folio.lruState.refs = LRU_REFS_REFERENCED;
    }
    lruvec.stalled_refaults[type]++;
    stalled = true;
  }

  if (recent) {
    lruvec.refaulted[type][hist][tier]++;
  } else {
    lruvec.avg_total[type][tier]++;
    lruvec.avg_refaulted[type][tier]++;
    lruvec.rdNonRecentFeedback++;
  }

  return { isRefault: true, activated, gentleRestored, stalled, recent, distance, tail };
}
