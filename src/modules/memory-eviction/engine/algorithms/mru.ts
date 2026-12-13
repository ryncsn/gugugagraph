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
 * Most Recently Used (MRU) policy plugged into `LinuxMMModel`.
 *
 * - Single `LinuxMMModel` doubly-linked `LruList` (`mru_list`).
 * - Always evicts from MRU head via `mm.listWalk(..., { direction: 'head_to_tail', maxSteps: 1 })`.
 */

const MRU_LIST = 'mru_list';

type MruLruState = Record<string, never>;
type MruFolio = Folio<MruLruState>;

export class MruPolicy implements LruPolicy<MruLruState, never> {
  readonly id = 'mru' as const;
  readonly supportsWalkMm = false;
  readonly usesShadowXarray = false;

  /** Initializes single MRU `struct list_head` (`lruvec_init` hook). */
  reset(mm: LinuxMmOps<MruLruState>): void {
    mm.createList(MRU_LIST);
  }

  /** Simulator helper: formats trace log for hardware MMU `pte_young` hit. */
  describePteHit(folio: MruFolio): string {
    return `pte_young set on ${folio.label}; awaits rmap scan at eviction`;
  }

  /** Implements `mm/folio.c: folio_mark_accessed()` hook — moves folio to MRU head under `lru_lock`. */
  folioMarkAccessed(
    folio: MruFolio,
    mm: LinuxMmOps<MruLruState>,
    req: PageAccessRequest
  ): PolicyHitResult {
    mm.listMove(folio, MRU_LIST); // auto-charges hit-path lruvec->lru_lock (+10)
    return {
      outcome: 'hit',
      detail: `folio_mark_accessed(${req.label}) → moved to MRU head`,
    };
  }

  /** Implements `mm/vmscan.c: shrink_lruvec()` hook — evicts MRU head directly. */
  shrinkLruvec(mm: LinuxMmOps<MruLruState>): MruFolio | null {
    if (mm.listSize(MRU_LIST) === 0) return null;

    let victim: MruFolio | null = null;
    mm.listWalk(MRU_LIST, { direction: 'head_to_tail', maxSteps: 1 }, (head) => {
      // MRU unconditionally evicts the MRU head (never consults pte_young, so no wasted rmap walk)
      mm.listDel(head);
      victim = head;
      return false;
    });
    return victim;
  }

  /** Implements `mm/folio.c: folio_add_lru()` hook — inserts new folio at MRU head. */
  folioAddLru(
    folio: MruFolio,
    _shadow: ShadowEntry<never> | undefined,
    mm: LinuxMmOps<MruLruState>,
    req: PageAccessRequest,
    evicted: MruFolio | null
  ): FolioAddResult<MruLruState> {
    const lruState: MruLruState = {};
    folio.lruState = lruState;
    mm.listAdd(MRU_LIST, folio);
    return {
      lruState,
      isRefault: false,
      detail: `MISS ${req.label} → MRU head${evicted ? `, evicted ${evicted.label} (MRU head)` : ''}`,
    };
  }

  /** Reports MRU half as Active and LRU half as Inactive. */
  getActiveInactiveCounts(mm: LinuxMmOps<MruLruState>): { active: number; inactive: number } {
    const n = mm.listSize(MRU_LIST);
    const half = Math.ceil(n / 2);
    return { active: half, inactive: n - half };
  }

  /** Simulator UI adapter: snapshots linear MRU -> LRU queue. */
  getVisualSnapshot(mm: LinuxMmOps<MruLruState>): LinearSnapshot {
    return {
      kind: 'mru',
      evictEnd: 'head',
      entries: mm.listSnapshot(MRU_LIST).map((n) => ({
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

export class MruAlgorithm extends LinuxMMModel<MruLruState, never> {
  constructor(capacity: number, options?: AlgoOptions) {
    super(new MruPolicy(), capacity, options);
  }

  override getVisualSnapshot(): LinearSnapshot {
    return super.getVisualSnapshot() as LinearSnapshot;
  }
}
