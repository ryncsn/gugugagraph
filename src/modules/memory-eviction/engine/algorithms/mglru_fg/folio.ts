import type { LinuxMmOps, PolicyHitResult, ShadowEntry } from '../../mm';
import type { PageAccessRequest } from '../../types';
import { lru_gen_add_folio } from './mm_inline';
import {
  LRU_GEN_ANON,
  LRU_GEN_FILE,
  type FgFolio,
  type FgLruvec,
  type FgPolicyState,
  type FgShadowPayload,
} from './state';
import { folio_inc_lru_refs } from './vmscan';
import { lru_gen_refault } from './workingset';

/**
 * Linux MGLRU-FG (`29d1ecb09844`) — `mm/folio.c` routines:
 * - `folio_mark_accessed()` -> `folio_inc_lru_refs(folio, 0)`
 * - `folio_add_lru()` (+ `lru_gen_refault()` + `filemap_read()` post-add `folio_mark_accessed()`)
 */

/** Exact `mm/folio.c:392 folio_mark_accessed()` under MGLRU-FG: lockless `folio_inc_lru_refs(folio, 0)`. */
export function folio_mark_accessed(
  lruvec: FgLruvec,
  folio: FgFolio,
  mm: LinuxMmOps<FgPolicyState>,
  req: PageAccessRequest
): PolicyHitResult {
  return folio_inc_lru_refs(lruvec, folio, 0, mm, req.label);
}

/**
 * Mimics `mm/filemap.c: filemap_add_folio()` + `mm/folio.c:438 folio_add_lru()` + `filemap_read()`.
 *
 * Simulation trade-off (no `folio_batch` deferred drain):
 * - In Linux, `folio_add_lru()` queues folios in `cpu_fbatches.lru_add` (`gen == -1`), so a race window
 *   exists where a folio may drain onto the LRU before `filemap_read()` calls `folio_mark_accessed()`.
 * - Here we omit `folio_batch` completely: synchronous `fd` reads (`!req.readahead`) always have their
 *   refs restored/incremented BEFORE `lru_gen_add_folio()` so `lru_gen_folio_seq()` directly places
 *   them in the intended generation. Readahead folios (`req.readahead`) are inserted onto the LRU first
 *   (with any refault-restored refs) and later touched by `folio_mark_accessed()` when consumed.
 */
export function folio_add_lru(
  lruvec: FgLruvec,
  folio: FgFolio,
  shadow: ShadowEntry<FgShadowPayload> | undefined,
  mm: LinuxMmOps<FgPolicyState>,
  req: PageAccessRequest
): { isRefault: boolean; restoredRefs: number; initialGen: number } {
  const type = folio.lruType === 'anon' ? LRU_GEN_ANON : LRU_GEN_FILE;
  folio.lruState = {
    type,
    listGen: -1,
    flagGen: -1,
    refs: 0,
    activeHint: false,
  };

  // 1. `mm/workingset.c: lru_gen_refault()` restores shadow refs / PG_active before LRU insertion
  const inFault = req.channel === 'mapped';
  const isRefault = lru_gen_refault(lruvec, folio, shadow, inFault, mm);
  const restoredRefs = folio.lruState.refs;

  // 2. Sync `read()` (`!readahead`): apply `folio_mark_accessed()` BEFORE LRU insertion (no folio_batch window)
  if (req.channel === 'fd' && !req.readahead) {
    folio_mark_accessed(lruvec, folio, mm, req);
  }

  // 3. `include/linux/mm_inline.h: lru_gen_add_folio()` (under `lruvec->lru_lock`)
  //    Swapped-in anon folios carry `PG_swapcache=1` even when their shadow is stale.
  const isSwapcache = type === LRU_GEN_ANON && Boolean(shadow);
  const initialGen = lru_gen_add_folio(lruvec, folio, mm, isSwapcache);

  // 4. Readahead folio: inserted onto LRU during readahead, then later consumed by `filemap_read()`
  if (req.channel === 'fd' && req.readahead) {
    folio_mark_accessed(lruvec, folio, mm, req);
  }

  return { isRefault, restoredRefs, initialGen };
}
