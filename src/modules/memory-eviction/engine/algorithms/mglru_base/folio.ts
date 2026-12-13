import type { LinuxMmOps, PolicyHitResult, ShadowEntry } from '../../mm';
import type { PageAccessRequest } from '../../types';
import { lru_gen_add_folio } from './mm_inline';
import {
  BASE_LRU_GEN_ANON,
  BASE_LRU_GEN_FILE,
  BASE_LRU_REFS_MAX,
  type BaseFolio,
  type BaseLruvec,
  type BasePolicyState,
  type BaseShadowPayload,
} from './state';
import { lru_gen_refault } from './workingset';

/**
 * Mainline Linux MGLRU (`f6d850656980^`) — `mm/folio.c` routines:
 * - `lru_gen_inc_refs()` (lockless atomic refs increment; NEVER proactively promotes gen!)
 * - `folio_mark_accessed()`
 * - `folio_add_lru()` (with `lru_gen_in_fault()` placement hint from commit `6cbdd9726fb5`)
 */

/** Exact `f6d850656980^:mm/folio.c:381 lru_gen_inc_refs()` */
export function lru_gen_inc_refs(
  folio: BaseFolio,
  mm: LinuxMmOps<BasePolicyState>,
  label = folio.label
): PolicyHitResult {
  const st = folio.lruState;
  if (st.refs === 0) {
    st.refs = 1;
    mm.folioAtomicFlagOp();
    return {
      outcome: 'hit',
      detail: `lru_gen_inc_refs(${label}): refs=1/4 (lockless CAS, stays gen ${st.flagGen})`,
    };
  }

  if (st.refs < BASE_LRU_REFS_MAX) {
    st.refs++;
    mm.folioAtomicFlagOp();
    return {
      outcome: 'hit',
      detail: `lru_gen_inc_refs(${label}): refs=${st.refs}/4 (lockless CAS, stays gen ${st.flagGen})`,
    };
  }

  const newlyWs = !st.workingset;
  if (newlyWs) {
    st.workingset = true;
    mm.folioAtomicFlagOp();
  }
  return {
    outcome: 'hit',
    detail: newlyWs
      ? `lru_gen_inc_refs(${label}): refs saturated -> sticky PG_workingset=1 (Tier 3 lock)`
      : `lru_gen_inc_refs(${label}): saturated (refs=4, WS=1, no-op)`,
  };
}

/** Exact `f6d850656980^:mm/folio.c:452 folio_mark_accessed()` under MGLRU */
export function folio_mark_accessed(
  folio: BaseFolio,
  mm: LinuxMmOps<BasePolicyState>,
  req: PageAccessRequest
): PolicyHitResult {
  return lru_gen_inc_refs(folio, mm, req.label);
}

/**
 * Mimics `f6d850656980^:mm/filemap.c: filemap_add_folio()` + `mm/folio.c:497 folio_add_lru()` + `filemap_read()`.
 *
 * Simulation trade-off (no `folio_batch` deferred drain):
 * - Sync `fd` reads (`!req.readahead`) apply `folio_mark_accessed()` -> `lru_gen_inc_refs()` BEFORE
 *   `lru_gen_add_folio()`, so `lru_gen_folio_seq()` sees `PG_referenced = 1` and places them into
 *   `max_seq - 2` (reproducing the cover-letter [13] `sqlite + grep` placement asymmetry).
 * - Readahead folios (`req.readahead`) are inserted onto the LRU first (at `min_seq` unless refault
 *   restored `PG_workingset`); when later consumed by `filemap_read()`, `lru_gen_inc_refs()` increments
 *   `refs` in place and NEVER moves the folio in the LRU.
 */
export function folio_add_lru(
  lruvec: BaseLruvec,
  folio: BaseFolio,
  shadow: ShadowEntry<BaseShadowPayload> | undefined,
  mm: LinuxMmOps<BasePolicyState>,
  req: PageAccessRequest
): { isRefault: boolean; targetGen: number } {
  const type = folio.lruType === 'anon' ? BASE_LRU_GEN_ANON : BASE_LRU_GEN_FILE;
  folio.lruState = {
    type,
    listGen: -1,
    flagGen: -1,
    refs: 0,
    workingset: false,
    activeHint: false,
  };

  // 1. `mm/workingset.c: lru_gen_refault()`
  const isRefault = lru_gen_refault(lruvec, folio, shadow, mm);

  // 2. `mm/folio.c:510-516`: `if (lru_gen_in_fault()) { if (workingset) set_active; else mark_accessed; }`
  const inFault = req.channel === 'mapped';
  if (inFault) {
    if (folio.lruState.workingset) {
      folio.lruState.activeHint = true;
    } else if (folio.lruState.refs === 0) {
      lru_gen_inc_refs(folio, mm, req.label);
    }
  }

  // 3. Sync `read()` (`!readahead`): set `PG_referenced` BEFORE `lru_gen_add_folio()` (no folio_batch window)
  if (req.channel === 'fd' && !req.readahead) {
    lru_gen_inc_refs(folio, mm, req.label);
  }

  // 4. `include/linux/mm_inline.h: lru_gen_add_folio()`
  //    Swapped-in anon folios carry `PG_swapcache=1` even when their shadow is stale.
  const isSwapcache = type === BASE_LRU_GEN_ANON && Boolean(shadow);
  const targetGen = lru_gen_add_folio(lruvec, folio, mm, isSwapcache);

  // 5. Readahead folio: inserted on LRU first (`min_seq`), then consumed later by `filemap_read()`.
  //    In original MGLRU, `lru_gen_inc_refs()` does NOT promote/move the folio in the LRU!
  if (req.channel === 'fd' && req.readahead) {
    lru_gen_inc_refs(folio, mm, req.label);
  }

  return { isRefault, targetGen };
}
