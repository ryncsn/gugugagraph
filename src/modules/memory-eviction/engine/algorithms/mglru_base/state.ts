import type { Folio } from '../../mm';

/**
 * Mainline Linux MGLRU (`f6d850656980^`, upstream before MGLRU-FG) — `include/linux/mmzone.h`
 * constants & `struct lru_gen_folio`.
 *
 * Completely standalone from `mglru_fg/` (zero shared MGLRU code).
 */

export const BASE_MAX_NR_GENS = 4;
export const BASE_MIN_NR_GENS = 2;
export const BASE_MAX_NR_TIERS = 4;
export const BASE_LRU_TIER_MIN = 0;
export const BASE_LRU_TIER_MAX = BASE_MAX_NR_TIERS - 1;
export const BASE_NR_HIST_GENS = 4;

/**
 * Simulator `MIN_LRU_BATCH` (`mm/vmscan.c`, 64 in kernel; fixed at 16 for RAM in {64, 128, 256}p).
 * Used as the PID noise floor in `positive_ctrl_err()` and initial prior in `lru_gen_balance_scan()`.
 */
export const BASE_MIN_LRU_BATCH = 16;

export const BASE_DEF_PRIORITY = 12;
export const BASE_AGING_PRIORITY = 8;
export const BASE_MIN_SWAPPINESS = 0;
export const BASE_MAX_SWAPPINESS = 200;
export const BASE_SWAPPINESS_ANON_ONLY = BASE_MAX_SWAPPINESS + 1;

// Upstream `LRU_REFS_WIDTH = 2` -> `LRU_REFS_MAX = BIT(2) = 4` (+ separate sticky `PG_workingset`)
export const BASE_LRU_REFS_MAX = 4;

export const BASE_LRU_GEN_ANON = 0 as const;
export const BASE_LRU_GEN_FILE = 1 as const;
export type BaseGenType = typeof BASE_LRU_GEN_ANON | typeof BASE_LRU_GEN_FILE;

export const BASE_GEN_LIST: [readonly string[], readonly string[]] = [
  ['base_anon_g0', 'base_anon_g1', 'base_anon_g2', 'base_anon_g3'],
  ['base_file_g0', 'base_file_g1', 'base_file_g2', 'base_file_g3'],
];

/** Policy-private `folio->flags` bits for Mainline MGLRU (`PG_referenced` + 2b `LRU_REFS_MASK` + sticky `PG_workingset`). */
export interface BasePolicyState {
  type: BaseGenType;
  listGen: number;
  flagGen: number;
  refs: number; // 0..4 (`PG_referenced` + `LRU_REFS_MASK`)
  workingset: boolean; // separate sticky `PG_workingset` bit
  activeHint: boolean; // transient `PG_active` placement hint (cleared on `lru_gen_add_folio`)
}

export interface BaseShadowPayload {
  evictedMinSeq: number;
  refs: number;
  workingset: boolean;
  type: BaseGenType;
}

export type BaseFolio = Folio<BasePolicyState>;

export interface BaseCtrlPos {
  refaulted: number;
  total: number;
  gain: number;
}

export interface BaseLruvec {
  min_seq: [number, number];
  max_seq: number;
  nr_pages: [number[], number[]];

  evicted: number[][][];
  refaulted: number[][][];
  protected: number[][][];
  avg_refaulted: [number[], number[]];
  avg_total: [number[], number[]];
  currentTierIdx: [number, number];

  anonScanCredit: number;
  agedThisStep: boolean;
  pteWalkedCount: number;
  lastAgingStep: number;
  lastAgingReason: string;
}

/** Mimics `mm/vmscan.c: lru_gen_init_lruvec()` — initializes upstream `struct lru_gen_folio`. */
export function createBaseLruvec(): BaseLruvec {
  return {
    min_seq: [0, 0],
    max_seq: BASE_MAX_NR_GENS - 1,
    nr_pages: [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ],
    evicted: [
      Array.from({ length: BASE_NR_HIST_GENS }, () => [0, 0, 0, 0]),
      Array.from({ length: BASE_NR_HIST_GENS }, () => [0, 0, 0, 0]),
    ],
    refaulted: [
      Array.from({ length: BASE_NR_HIST_GENS }, () => [0, 0, 0, 0]),
      Array.from({ length: BASE_NR_HIST_GENS }, () => [0, 0, 0, 0]),
    ],
    protected: [
      Array.from({ length: BASE_NR_HIST_GENS }, () => [0, 0, 0, 0]),
      Array.from({ length: BASE_NR_HIST_GENS }, () => [0, 0, 0, 0]),
    ],
    avg_refaulted: [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ],
    avg_total: [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ],
    currentTierIdx: [BASE_LRU_TIER_MAX, BASE_LRU_TIER_MAX],
    anonScanCredit: 0,
    agedThisStep: false,
    pteWalkedCount: 0,
    lastAgingStep: -1,
    lastAgingReason: 'init',
  };
}
