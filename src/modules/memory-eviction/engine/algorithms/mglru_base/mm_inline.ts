import type { LinuxMmOps } from '../../mm';
import {
  BASE_GEN_LIST,
  BASE_LRU_GEN_ANON,
  BASE_MAX_NR_GENS,
  BASE_MAX_NR_TIERS,
  BASE_MIN_NR_GENS,
  BASE_NR_HIST_GENS,
  type BaseFolio,
  type BaseGenType,
  type BaseLruvec,
  type BasePolicyState,
} from './state';

/**
 * Mainline Linux MGLRU (`f6d850656980^`) — `include/linux/mm_inline.h` helpers.
 */

/** Mimics `include/linux/mm_inline.h: lru_gen_from_seq()` — maps monotonic seq to ring slot `[0..3]`. */
export function lru_gen_from_seq(seq: number): number {
  return ((seq % BASE_MAX_NR_GENS) + BASE_MAX_NR_GENS) % BASE_MAX_NR_GENS;
}

/** Mimics `include/linux/mm_inline.h: lru_hist_from_seq()` — maps seq to PID history bin `[0..3]`. */
export function lru_hist_from_seq(seq: number): number {
  return ((seq % BASE_NR_HIST_GENS) + BASE_NR_HIST_GENS) % BASE_NR_HIST_GENS;
}

/** Mimics `f6d850656980^:include/linux/mm_inline.h:152 lru_tier_from_refs(refs, workingset)`. */
export function lru_tier_from_refs(refs: number, workingset: boolean): number {
  if (workingset) return BASE_MAX_NR_TIERS - 1;
  if (refs <= 1) return 0;
  if (refs === 2) return 1;
  return 2; // order_base_2(3) = 2, order_base_2(4) = 2
}

/** Mimics `mm/vmscan.c: get_nr_gens()` — active generation span `max_seq - min_seq[type] + 1`. */
export function get_nr_gens(lruvec: BaseLruvec, type: BaseGenType): number {
  return lruvec.max_seq - lruvec.min_seq[type] + 1;
}

/** Mimics `f6d850656980^:include/linux/mm_inline.h:249 lru_gen_is_active()` — top 2 gens. */
export function lru_gen_is_active(lruvec: BaseLruvec, gen: number): boolean {
  return (
    gen === lru_gen_from_seq(lruvec.max_seq) ||
    gen === lru_gen_from_seq(lruvec.max_seq - 1)
  );
}

/** Mimics `include/linux/mm_inline.h: lru_gen_update_size()` — updates logical `nr_pages[type][gen]`. */
export function lru_gen_update_size(
  lruvec: BaseLruvec,
  type: BaseGenType,
  oldGen: number,
  newGen: number
): void {
  if (oldGen >= 0) lruvec.nr_pages[type][oldGen]--;
  if (newGen >= 0) lruvec.nr_pages[type][newGen]++;
}

/** Mimics `mm/vmscan.c: lruvec_evictable_size()` (per-type resident sum across all 4 generations). */
export function lruvec_type_size(mm: LinuxMmOps<BasePolicyState>, type: BaseGenType): number {
  return (
    mm.listSize(BASE_GEN_LIST[type][0]) +
    mm.listSize(BASE_GEN_LIST[type][1]) +
    mm.listSize(BASE_GEN_LIST[type][2]) +
    mm.listSize(BASE_GEN_LIST[type][3])
  );
}

/**
 * Mimics `f6d850656980^:include/linux/mm_inline.h:305 lru_gen_folio_seq()`:
 * - `PG_active`: `MIN_NR_GENS - workingset`
 * - Non-refault ANON (`!file && !swapcache`): `MIN_NR_GENS`
 * - File / refaulted anon: `MAX_NR_GENS - (workingset || referenced)`
 *   (Note the `PG_referenced` placement quirk from commit `6cbdd9726fb5`!)
 */
export function lru_gen_folio_seq(
  lruvec: BaseLruvec,
  folio: BaseFolio,
  isSwapcache: boolean
): number {
  const st = folio.lruState;
  const referenced = st.refs >= 1;
  let age: number;
  if (st.activeHint) {
    age = BASE_MIN_NR_GENS - (st.workingset ? 1 : 0);
  } else if (st.type === BASE_LRU_GEN_ANON && !isSwapcache) {
    age = BASE_MIN_NR_GENS;
  } else {
    age = BASE_MAX_NR_GENS - (st.workingset || referenced ? 1 : 0);
  }
  return Math.max(lruvec.max_seq - age + 1, lruvec.min_seq[st.type]);
}

/** Mimics `f6d850656980^:include/linux/mm_inline.h: lru_gen_add_folio()`. */
export function lru_gen_add_folio(
  lruvec: BaseLruvec,
  folio: BaseFolio,
  mm: LinuxMmOps<BasePolicyState>,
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

  st.activeHint = false;
  st.flagGen = gen;
  st.listGen = gen;
  lru_gen_update_size(lruvec, st.type, -1, gen);

  if (tail) {
    mm.listAddTail(BASE_GEN_LIST[st.type][gen], folio);
  } else {
    mm.listAdd(BASE_GEN_LIST[st.type][gen], folio);
  }
  return gen;
}

/** Mimics `f6d850656980^:include/linux/mm_inline.h: lru_gen_del_folio()`. */
export function lru_gen_del_folio(
  lruvec: BaseLruvec,
  folio: BaseFolio,
  mm: LinuxMmOps<BasePolicyState>
): void {
  const st = folio.lruState;
  mm.listDel(folio);
  lru_gen_update_size(lruvec, st.type, st.flagGen, -1);
}
