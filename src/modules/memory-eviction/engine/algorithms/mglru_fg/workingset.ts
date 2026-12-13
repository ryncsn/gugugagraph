import type { LinuxMmOps, ShadowEntry } from '../../mm';
import { lru_hist_from_seq, lru_tier_from_refs } from './mm_inline';
import {
  LRU_REFS_PROTECTED,
  LRU_REFS_REFERENCED,
  MAX_NR_GENS,
  type FgFolio,
  type FgLruvec,
  type FgPolicyState,
  type FgShadowPayload,
} from './state';

/**
 * Linux MGLRU-FG (`29d1ecb09844`) — `mm/workingset.c` routines:
 * - `lru_gen_eviction()`
 * - `lru_gen_test_recent()`
 * - `lru_gen_refault()`
 */

/** Exact `mm/workingset.c:241 lru_gen_eviction()`: records `evicted[hist][type][tier]` and packs shadow. */
export function lru_gen_eviction(lruvec: FgLruvec, folio: FgFolio): FgShadowPayload {
  const type = folio.lruState.type;
  const refs = folio.lruState.refs;
  const tier = lru_tier_from_refs(refs);
  const minSeq = lruvec.min_seq[type];
  const hist = lru_hist_from_seq(minSeq);

  lruvec.evicted[type][hist][tier]++;

  return {
    evictedMinSeq: minSeq,
    refs,
    type,
  };
}

/** Exact `mm/workingset.c:278 lru_gen_test_recent()`: `abs_diff(max_seq, evicted_min_seq) < MAX_NR_GENS`. */
export function lru_gen_test_recent(lruvec: FgLruvec, payload: FgShadowPayload): boolean {
  return Math.abs(lruvec.max_seq - payload.evictedMinSeq) < MAX_NR_GENS;
}

/**
 * Exact `mm/workingset.c:297 lru_gen_refault()`:
 * - Records `refaulted[hist][type][tier]` if recent.
 * - Restores `refs = min(shadow.refs, LRU_REFS_PROTECTED)` when `shadow.refs >= LRU_REFS_REFERENCED`.
 * - Sets transient `PG_active` hint when `inFault` (`lru_gen_in_fault()`, i.e. mapped page fault).
 */
export function lru_gen_refault(
  lruvec: FgLruvec,
  folio: FgFolio,
  shadow: ShadowEntry<FgShadowPayload> | undefined,
  inFault: boolean,
  mm: LinuxMmOps<FgPolicyState>
): boolean {
  if (!shadow || !lru_gen_test_recent(lruvec, shadow.payload)) {
    return false;
  }

  const type = folio.lruState.type;
  const hist = lru_hist_from_seq(lruvec.min_seq[type]);
  const refs = shadow.payload.refs;
  const tier = lru_tier_from_refs(refs);

  lruvec.refaulted[type][hist][tier]++;
  mm.recordRefault();

  if (refs >= LRU_REFS_REFERENCED) {
    if (inFault) {
      folio.lruState.activeHint = true;
    }
    folio.lruState.refs = Math.min(refs, LRU_REFS_PROTECTED);
  }

  return true;
}
