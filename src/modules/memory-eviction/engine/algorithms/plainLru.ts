import {
  LinuxMMModel,
  type Folio,
  type FolioAddResult,
  type LinuxMmOps,
  type LruPolicy,
  type PolicyHitResult,
  type ShadowEntry,
} from '../mm';
import type { AlgoOptions, LinearSnapshot, PageAccessRequest } from '../types';

/**
 * Textbook single-list Plain LRU policy plugged into `LinuxMMModel`.
 *
 * - Single `LinuxMMModel` doubly-linked `LruList` (`plain_lru`).
 * - FD read() hits (`folio_mark_accessed`) call `mm.listMove()` (auto-charges hot-path `lru_lock`).
 * - Eviction walks tail -> head via `mm.listWalk()` calling `mm.folioReferenced()`.
 */

const LRU_LIST = 'plain_lru';

type PlainLruState = Record<string, never>;
type PlainLruFolio = Folio<PlainLruState>;

export class PlainLruPolicy implements LruPolicy<PlainLruState, never> {
  readonly id = 'plain_lru' as const;
  readonly supportsWalkMm = false;
  readonly usesShadowXarray = false;

  /** Initializes single Plain LRU `struct list_head` (`lruvec_init` hook). */
  reset(mm: LinuxMmOps<PlainLruState>): void {
    mm.createList(LRU_LIST);
  }

  /** Simulator helper: formats trace log for hardware MMU `pte_young` hit. */
  describePteHit(folio: PlainLruFolio): string {
    return `pte_young set on ${folio.label}; awaits rmap scan at LRU tail`;
  }

  /** Implements `mm/folio.c: folio_mark_accessed()` hook — moves folio to MRU head under `lru_lock`. */
  folioMarkAccessed(
    folio: PlainLruFolio,
    mm: LinuxMmOps<PlainLruState>,
    req: PageAccessRequest
  ): PolicyHitResult {
    mm.listMove(folio, LRU_LIST); // auto-charges hit-path lruvec->lru_lock (+10)
    mm.recordPromotion(false);
    return {
      outcome: 'hit',
      detail: `folio_mark_accessed(${req.label}) → moved to MRU head`,
    };
  }

  /** Implements `mm/vmscan.c: shrink_lruvec()` hook — walks LRU tail with eviction-time `folio_referenced()`. */
  shrinkLruvec(mm: LinuxMmOps<PlainLruState>): PlainLruFolio | null {
    if (mm.listSize(LRU_LIST) === 0) return null;

    let victim: PlainLruFolio | null = null;
    mm.listWalk(
      LRU_LIST,
      { direction: 'tail_to_head', wrap: true, maxSteps: mm.capacity * 4 + 8 },
      (candidate) => {
        if (mm.folioReferenced(candidate)) {
          mm.listMove(candidate, LRU_LIST);
          mm.recordPromotion(false);
          return true;
        }
        mm.listDel(candidate);
        victim = candidate;
        return false;
      }
    );

    if (victim) return victim;
    const fb = mm.listTail(LRU_LIST);
    if (fb) mm.listDel(fb);
    return fb;
  }

  /** Implements `mm/folio.c: folio_add_lru()` hook — inserts new folio at MRU head. */
  folioAddLru(
    folio: PlainLruFolio,
    _shadow: ShadowEntry<never> | undefined,
    mm: LinuxMmOps<PlainLruState>,
    req: PageAccessRequest,
    evicted: PlainLruFolio | null
  ): FolioAddResult<PlainLruState> {
    const lruState: PlainLruState = {};
    folio.lruState = lruState;
    mm.listAdd(LRU_LIST, folio);
    return {
      lruState,
      isRefault: false,
      detail: `MISS ${req.label} → MRU head${evicted ? `, evicted ${evicted.label} (LRU tail)` : ''}`,
    };
  }

  /** Reports MRU half as Active and LRU half as Inactive. */
  getActiveInactiveCounts(mm: LinuxMmOps<PlainLruState>): { active: number; inactive: number } {
    const n = mm.listSize(LRU_LIST);
    const half = Math.ceil(n / 2);
    return { active: half, inactive: n - half };
  }

  /** Simulator UI adapter: snapshots linear MRU -> LRU queue. */
  getVisualSnapshot(mm: LinuxMmOps<PlainLruState>): LinearSnapshot {
    return {
      kind: 'plain_lru',
      evictEnd: 'tail',
      entries: mm.listSnapshot(LRU_LIST).map((n) => ({
        pageId: n.pageId,
        label: n.label,
        tag: n.tag,
        pteAccessed: n.pteYoung,
        accessCount: n.accessCount,
        justHit: n.justHit,
        justInserted: n.justInserted,
      })),
    };
  }
}

export class PlainLruAlgorithm extends LinuxMMModel<PlainLruState, never> {
  constructor(capacity: number, options?: AlgoOptions) {
    super(new PlainLruPolicy(), capacity, options);
  }

  override getVisualSnapshot(): LinearSnapshot {
    return super.getVisualSnapshot() as LinearSnapshot;
  }
}
