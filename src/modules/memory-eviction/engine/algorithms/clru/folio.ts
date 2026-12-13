import type { LinuxMmOps, PolicyHitResult, ShadowEntry } from '../../mm';
import type { PageAccessRequest, StepOutcome } from '../../types';
import {
  ACTIVE_LIST,
  INACTIVE_LIST,
  WORKINGSET_ANON,
  WORKINGSET_FILE,
  type ClruFolio,
  type ClruLruState,
  type ClruLruvec,
  type ClruShadowPayload,
} from './state';
import { workingset_activation, workingset_refault } from './workingset';

/**
 * Classical Linux LRU (`f6d850656980^`) — `mm/folio.c` routines:
 * - `folio_activate()`
 * - `folio_mark_accessed()`
 * - `folio_add_lru()`
 */

/** `mm/folio.c: folio_activate()` — moves folio Inactive -> Active under `lruvec->lru_lock` (+10). */
export function folio_activate(folio: ClruFolio, mm: LinuxMmOps<ClruLruState>): void {
  folio.lruState.active = true;
  folio.justPromoted = true;
  mm.listMove(folio, ACTIVE_LIST[folio.lruState.type]);
  mm.recordPromotion(false);
}

/** Exact `mm/folio.c:452 folio_mark_accessed()` (non-MGLRU 2-bit state machine) */
export function folio_mark_accessed(
  lruvec: ClruLruvec,
  folio: ClruFolio,
  mm: LinuxMmOps<ClruLruState>,
  req: PageAccessRequest
): PolicyHitResult {
  const st = folio.lruState;
  let outcome: StepOutcome = 'hit';
  let detail: string;

  if (!st.referenced) {
    st.referenced = true;
    mm.folioAtomicFlagOp(); // lockless `folio_set_referenced()`
    detail = st.active
      ? `folio_mark_accessed(${req.label}): Active(R=0→1) [atomic]`
      : `folio_mark_accessed(${req.label}): Inactive(R=0→1) [atomic]`;
  } else if (!st.active) {
    folio_activate(folio, mm); // acquires hot-path `lruvec->lru_lock`!
    st.referenced = false;
    workingset_activation(lruvec);
    outcome = 'hit_promote';
    detail = `folio_activate(${req.label}): Inactive(R=1) → Active(R=0) [lru_lock!]`;
  } else {
    detail = `folio_mark_accessed(${req.label}): Active(R=1) saturated (2-bit ceiling)`;
  }

  return { outcome, detail };
}

/**
 * Mimics `mm/filemap.c: filemap_add_folio()` + `mm/folio.c:497 folio_add_lru()` + `filemap_read()`.
 *
 * Simulation trade-off (no `folio_batch` deferred drain):
 * - Both new anon (`do_anonymous_page()`) and file pages start on Inactive unless `workingset_refault()`
 *   activates them. Sync `fd` reads (`!readahead`) set `PG_referenced` before `lruvec_add_folio()`;
 *   readahead folios set it afterward when consumed by `filemap_read()`.
 */
export function folio_add_lru(
  lruvec: ClruLruvec,
  folio: ClruFolio,
  shadow: ShadowEntry<ClruShadowPayload> | undefined,
  mm: LinuxMmOps<ClruLruState>,
  req: PageAccessRequest
): { isRefault: boolean } {
  const type = folio.lruType === 'anon' ? WORKINGSET_ANON : WORKINGSET_FILE;
  folio.lruState = {
    type,
    active: false,
    referenced: false,
    workingset: false,
  };

  // 1. `mm/workingset.c: workingset_refault()` before `folio_add_lru()`
  const isRefault = workingset_refault(lruvec, folio, shadow, mm);

  // 2. Sync `read()` (`!readahead`): set `PG_referenced` before LRU insertion (no folio_batch window)
  if (req.channel === 'fd' && !req.readahead) {
    folio.lruState.referenced = true;
    mm.folioAtomicFlagOp();
  }

  // 3. `include/linux/mm_inline.h: lruvec_add_folio()` under `lruvec->lru_lock`
  mm.listAdd(folio.lruState.active ? ACTIVE_LIST[type] : INACTIVE_LIST[type], folio);

  // 4. Readahead folio: consumed later by `filemap_read()` -> sets `PG_referenced = 1`
  if (req.channel === 'fd' && req.readahead) {
    folio.lruState.referenced = true;
    mm.folioAtomicFlagOp();
  }

  return { isRefault };
}
