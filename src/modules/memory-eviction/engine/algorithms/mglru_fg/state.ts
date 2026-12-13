import type { Folio, LinuxMmOps } from '../../mm';

/**
 * Linux MGLRU-FG (`29d1ecb09844`) — `include/linux/mmzone.h` constants & `struct lru_gen_folio`.
 *
 * Standalone module (zero shared code with `mglru_base/`).
 * Kernel simplifications (single-threaded model):
 * - Omits per-CPU `folio_lru_batch`, temporary LRU isolation staging lists, rmap locks, KSM, and Bloom filter.
 */

export const MAX_NR_GENS = 4;
export const MIN_NR_GENS = 2;
export const MAX_NR_TIERS = 4;
export const LRU_TIER_MIN = 0;
export const LRU_TIER_MAX = MAX_NR_TIERS - 1;
export const NR_HIST_GENS = 4;

/**
 * Simulator `MIN_LRU_BATCH` (`mm/vmscan.c`, 64 in kernel; fixed at 16 for RAM in {64, 128, 256}p).
 * Used as the PID noise floor in `positive_ctrl_err()` and initial prior in `lru_gen_balance_scan()`.
 */
export const MIN_LRU_BATCH = 16;

export const DEF_PRIORITY = 12;
export const AGING_PRIORITY = 8;
export const MIN_SWAPPINESS = 0;
export const MAX_SWAPPINESS = 200;
export const SWAPPINESS_ANON_ONLY = MAX_SWAPPINESS + 1;

// Unified 3-bit LRU refs thresholds (`include/linux/mmzone.h`)
export const LRU_REFS_REFERENCED = 1;
export const LRU_REFS_WORKINGSET = 2;
export const LRU_REFS_PROTECTED = 3;
export const LRU_REFS_ACTIVATED = 3;
export const LRU_REFS_MAX = 7;

// `folio_inc_lru_refs()` flags (`include/linux/mmzone.h`)
export const LRU_REF_MAPPED = 1 << 0;
export const LRU_REF_EXEC = 1 << 1;
export const LRU_REF_FORCE = 1 << 2;

export const LRU_GEN_ANON = 0 as const;
export const LRU_GEN_FILE = 1 as const;
export type LruGenType = typeof LRU_GEN_ANON | typeof LRU_GEN_FILE;

export const FG_GEN_LIST: [readonly string[], readonly string[]] = [
  ['fg_anon_g0', 'fg_anon_g1', 'fg_anon_g2', 'fg_anon_g3'],
  ['fg_file_g0', 'fg_file_g1', 'fg_file_g2', 'fg_file_g3'],
];

/** Policy-private `folio->flags` bits for MGLRU-FG (`LRU_GEN_MASK` + unified 3-bit `LRU_REFS_MASK`). */
export interface FgPolicyState {
  type: LruGenType;
  listGen: number; // physical linked list index (0..3)
  flagGen: number; // logical gen stored in folio->flags (0..3)
  refs: number; // unified 3-bit refs (0..7)
  activeHint: boolean; // transient PG_active placement hint (set on fault-driven refault, cleared on lru_gen_add_folio)
}

/** Packed XArray shadow entry produced by `lru_gen_eviction()`. */
export interface FgShadowPayload {
  evictedMinSeq: number;
  refs: number;
  type: LruGenType;
}

export type FgFolio = Folio<FgPolicyState>;

/** `struct ctrl_pos` (`mm/vmscan.c`) */
export interface CtrlPos {
  refaulted: number;
  total: number;
  gain: number;
}

/** Optional hooks for the Refault-Distance patch (`61e848965d00`, `mglru_fg_rd/`) layered on MGLRU-FG. */
export interface FgRdHooks {
  onSeqAdvance: (type: LruGenType) => void;
  isStalled: (swappiness: number, mm: LinuxMmOps<FgPolicyState>) => boolean;
  onStallAge: () => void;
}

/** `struct lru_gen_folio` + scan state owned by `MglruFgPolicy`. */
export interface FgLruvec {
  min_seq: [number, number];
  max_seq: number;
  /** Logical per-gen page counts `nr_pages[type][gen]` (updated locklessly on lazy promotion) */
  nr_pages: [number[], number[]];

  // PID history ring: [type][hist][tier]
  evicted: number[][][];
  refaulted: number[][][];
  protected: number[][][];
  // Exponential moving averages (`mm/vmscan.c: reset_ctrl_pos`, integer `/ 2` halving)
  avg_refaulted: [number[], number[]];
  avg_total: [number[], number[]];
  currentTierIdx: [number, number];

  // Reclaim balance & aging telemetry
  anonScanCredit: number;
  agedThisStep: boolean;
  pteWalkedCount: number;
  lastAgingStep: number;
  lastAgingReason: string;

  /** Present only on `MglruFgRdPolicy` (`61e84896` RD patch); undefined on vanilla `MglruFgPolicy`. */
  rdHooks?: FgRdHooks;
}

/** Mimics `mm/vmscan.c: lru_gen_init_lruvec()` — initializes `struct lru_gen_folio` state. */
export function createFgLruvec(): FgLruvec {
  return {
    min_seq: [0, 0],
    max_seq: MAX_NR_GENS - 1,
    nr_pages: [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ],
    evicted: [
      Array.from({ length: NR_HIST_GENS }, () => [0, 0, 0, 0]),
      Array.from({ length: NR_HIST_GENS }, () => [0, 0, 0, 0]),
    ],
    refaulted: [
      Array.from({ length: NR_HIST_GENS }, () => [0, 0, 0, 0]),
      Array.from({ length: NR_HIST_GENS }, () => [0, 0, 0, 0]),
    ],
    protected: [
      Array.from({ length: NR_HIST_GENS }, () => [0, 0, 0, 0]),
      Array.from({ length: NR_HIST_GENS }, () => [0, 0, 0, 0]),
    ],
    avg_refaulted: [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ],
    avg_total: [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ],
    currentTierIdx: [LRU_TIER_MAX, LRU_TIER_MAX],
    anonScanCredit: 0,
    agedThisStep: false,
    pteWalkedCount: 0,
    lastAgingStep: -1,
    lastAgingReason: 'init',
  };
}
