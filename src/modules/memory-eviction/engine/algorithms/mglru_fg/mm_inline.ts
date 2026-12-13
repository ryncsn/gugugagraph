import type { LinuxMmOps } from '../../mm';
import {
  FG_GEN_LIST,
  LRU_GEN_ANON,
  LRU_REFS_ACTIVATED,
  LRU_REFS_WORKINGSET,
  MAX_NR_GENS,
  MIN_NR_GENS,
  NR_HIST_GENS,
  type FgFolio,
  type FgLruvec,
  type FgPolicyState,
  type LruGenType,
} from './state';

/**
 * Linux MGLRU-FG (`29d1ecb09844`) — `include/linux/mm_inline.h` helpers.
 */

/** Mimics `include/linux/mm_inline.h: lru_gen_from_seq()` — maps monotonic seq to ring slot `[0..3]`. */
export function lru_gen_from_seq(seq: number): number {
  return ((seq % MAX_NR_GENS) + MAX_NR_GENS) % MAX_NR_GENS;
}

/** Mimics `include/linux/mm_inline.h: lru_hist_from_seq()` — maps seq to PID history bin `[0..3]`. */
export function lru_hist_from_seq(seq: number): number {
  return ((seq % NR_HIST_GENS) + NR_HIST_GENS) % NR_HIST_GENS;
}

/** Mimics `include/linux/mm_inline.h: lru_tier_from_refs()` — `refs < LRU_REFS_WORKINGSET ? 0 : fls(refs - 1)`. */
export function lru_tier_from_refs(refs: number): number {
  if (refs < LRU_REFS_WORKINGSET) return 0;
  return Math.floor(Math.log2(refs - 1)) + 1;
}

/** Mimics `include/linux/mm_inline.h: lru_refs_is_workingset()` (`refs >= LRU_REFS_WORKINGSET`). */
export function lru_refs_is_workingset(refs: number): boolean {
  return refs >= LRU_REFS_WORKINGSET;
}

/** Mimics `include/linux/mm_inline.h: lru_refs_is_active()` (`refs >= LRU_REFS_ACTIVATED`). */
export function lru_refs_is_active(refs: number): boolean {
  return refs >= LRU_REFS_ACTIVATED;
}

/** Mimics `mm/vmscan.c: get_nr_gens()` — active generation span `max_seq - min_seq[type] + 1`. */
export function get_nr_gens(lruvec: FgLruvec, type: LruGenType): number {
  return lruvec.max_seq - lruvec.min_seq[type] + 1;
}

/** Mimics `include/linux/mm_inline.h: lru_gen_is_old()` — true for the `MIN_NR_GENS` (2) expiring gens. */
export function lru_gen_is_old(lruvec: FgLruvec, type: LruGenType, gen: number): boolean {
  const minSeq = lruvec.min_seq[type];
  return gen === lru_gen_from_seq(minSeq) || gen === lru_gen_from_seq(minSeq + 1);
}

/** Mimics `include/linux/mm_inline.h: lru_gen_update_size()` — updates logical `nr_pages[type][gen]`. */
export function lru_gen_update_size(
  lruvec: FgLruvec,
  type: LruGenType,
  oldGen: number,
  newGen: number
): void {
  if (oldGen >= 0) lruvec.nr_pages[type][oldGen]--;
  if (newGen >= 0) lruvec.nr_pages[type][newGen]++;
}

/** Mimics `mm/vmscan.c: lruvec_evictable_size()` (per-type resident sum across all 4 generations). */
export function lruvec_type_size(mm: LinuxMmOps<FgPolicyState>, type: LruGenType): number {
  return (
    mm.listSize(FG_GEN_LIST[type][0]) +
    mm.listSize(FG_GEN_LIST[type][1]) +
    mm.listSize(FG_GEN_LIST[type][2]) +
    mm.listSize(FG_GEN_LIST[type][3])
  );
}

/**
 * Exact `include/linux/mm_inline.h: lru_gen_folio_seq()` (`29d1ecb09844`):
 * - `PG_active` (fault-driven refault or rmap activate): `MIN_NR_GENS - workingset`
 * - Non-refault ANON (`!file && !swapcache`): `MIN_NR_GENS`
 * - File / refaulted anon: `MAX_NR_GENS - workingset` (single-access `refs=1` starts at `min_seq`)
 */
export function lru_gen_folio_seq(
  lruvec: FgLruvec,
  folio: FgFolio,
  isSwapcache: boolean
): number {
  const st = folio.lruState;
  const workingset = lru_refs_is_workingset(st.refs);
  let age: number;
  if (st.activeHint) {
    age = MIN_NR_GENS - (workingset ? 1 : 0);
  } else if (st.type === LRU_GEN_ANON && !isSwapcache) {
    age = MIN_NR_GENS;
  } else {
    age = MAX_NR_GENS - (workingset ? 1 : 0);
  }
  return Math.max(lruvec.max_seq - age + 1, lruvec.min_seq[st.type]);
}

/**
 * Exact `include/linux/mm_inline.h: lru_gen_add_folio()`:
 * Places folio into `[minSeqCap..maxSeqCap]`, clears transient `PG_active` hint,
 * updates `nr_pages`, and inserts onto `folios[gen][type]`.
 */
export function lru_gen_add_folio(
  lruvec: FgLruvec,
  folio: FgFolio,
  mm: LinuxMmOps<FgPolicyState>,
  isSwapcache: boolean,
  minSeqCap = 0,
  maxSeqCap = Number.MAX_SAFE_INTEGER,
  tail = false
): number {
  const st = folio.lruState;
  let seq = lru_gen_folio_seq(lruvec, folio, isSwapcache);
  seq = Math.max(seq, Math.min(minSeqCap, lruvec.max_seq));
  seq = Math.min(seq, maxSeqCap);
  const gen = lru_gen_from_seq(seq);

  st.activeHint = false; // cleared on add (`set_mask_bits(..., LRU_GEN_MASK | BIT(PG_active), ...)`)
  st.flagGen = gen;
  st.listGen = gen;
  lru_gen_update_size(lruvec, st.type, -1, gen);

  if (tail) {
    mm.listAddTail(FG_GEN_LIST[st.type][gen], folio);
  } else {
    mm.listAdd(FG_GEN_LIST[st.type][gen], folio);
  }
  return gen;
}

/** Exact `include/linux/mm_inline.h: lru_gen_del_folio()`: unlinks and decrements `nr_pages`. */
export function lru_gen_del_folio(
  lruvec: FgLruvec,
  folio: FgFolio,
  mm: LinuxMmOps<FgPolicyState>
): void {
  const st = folio.lruState;
  mm.listDel(folio);
  lru_gen_update_size(lruvec, st.type, st.flagGen, -1);
}
