import type { LinuxMmOps, ShadowEntry } from '../../mm';
import { lru_hist_from_seq, lru_tier_from_refs } from './mm_inline';
import {
  BASE_MAX_NR_GENS,
  type BaseFolio,
  type BaseLruvec,
  type BasePolicyState,
  type BaseShadowPayload,
} from './state';

/**
 * Mainline Linux MGLRU (`f6d850656980^`) — `mm/workingset.c` routines:
 * - `lru_gen_eviction()`
 * - `lru_gen_test_recent()`
 * - `lru_gen_refault()`
 */

/** Exact `f6d850656980^:mm/workingset.c:235 lru_gen_eviction()` */
export function lru_gen_eviction(lruvec: BaseLruvec, folio: BaseFolio): BaseShadowPayload {
  const type = folio.lruState.type;
  const refs = folio.lruState.refs;
  const workingset = folio.lruState.workingset;
  const tier = lru_tier_from_refs(refs, workingset);
  const minSeq = lruvec.min_seq[type];
  const hist = lru_hist_from_seq(minSeq);

  lruvec.evicted[type][hist][tier]++;

  return {
    evictedMinSeq: minSeq,
    refs,
    workingset,
    type,
  };
}

/** Exact `f6d850656980^:mm/workingset.c:273 lru_gen_test_recent()` */
export function lru_gen_test_recent(lruvec: BaseLruvec, payload: BaseShadowPayload): boolean {
  return Math.abs(lruvec.max_seq - payload.evictedMinSeq) < BASE_MAX_NR_GENS;
}

/**
 * Exact `f6d850656980^:mm/workingset.c:292 lru_gen_refault()`:
 * - Unpacks `refs = max(shadow.refs - 1, 0) + 1`, records `refaulted[hist][type][tier]`.
 * - If `shadow.workingset`: restores sticky `PG_workingset = true` (and `folio_add_lru` sets `PG_active` in fault).
 * - Else: writes `LRU_REFS_MASK` without `PG_referenced`, so `folio_lru_refs()` remains 0 until
 *   `folio_mark_accessed()` -> `lru_gen_inc_refs()` runs `folio_set_lru_refs(folio, 1)`.
 */
export function lru_gen_refault(
  lruvec: BaseLruvec,
  folio: BaseFolio,
  shadow: ShadowEntry<BaseShadowPayload> | undefined,
  mm: LinuxMmOps<BasePolicyState>
): boolean {
  if (!shadow || !lru_gen_test_recent(lruvec, shadow.payload)) {
    return false;
  }

  const type = folio.lruState.type;
  const hist = lru_hist_from_seq(lruvec.min_seq[type]);
  const unpackedRefs = Math.max(shadow.payload.refs - 1, 0) + 1;
  const tier = lru_tier_from_refs(unpackedRefs, shadow.payload.workingset);

  lruvec.refaulted[type][hist][tier]++;
  mm.recordRefault();

  if (shadow.payload.workingset) {
    folio.lruState.workingset = true;
  }

  return true;
}
