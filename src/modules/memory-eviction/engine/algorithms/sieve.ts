import {
  LinuxMMModel,
  type Folio,
  type FolioAddResult,
  type LinuxMmOps,
  type LruPolicy,
  type PolicyHitResult,
  type ShadowEntry,
} from '../mm';
import type { AlgoOptions, PageAccessRequest, SieveSnapshot } from '../types';

/**
 * SIEVE Cache Eviction Policy (Zhang et al., NSDI '24) plugged into `LinuxMMModel`.
 *
 * - Single `LinuxMMModel` doubly-linked `LruList` (`sieve_fifo`) + O(1) hand cursor pointer.
 * - FD read() hits (`folio_mark_accessed`) set `visited = true` locklessly in place (0 `lru_lock`).
 * - Eviction hand sweeps via `mm.listWalk(..., { startFrom: hand, wrap: true })`, automatically
 *   charging `PGSCAN` (+1) per visited folio and `folio_referenced()` (+10) on mapped folios!
 */

const FIFO_LIST = 'sieve_fifo';

interface SieveLruState {
  visited: boolean;
}

type SieveFolio = Folio<SieveLruState>;

export class SievePolicy implements LruPolicy<SieveLruState, never> {
  readonly id = 'sieve' as const;
  readonly supportsWalkMm = false;
  readonly usesShadowXarray = false;

  private hand: SieveFolio | null = null;

  /** Initializes SIEVE FIFO `struct list_head` (`lruvec_init` hook) and resets eviction hand. */
  reset(mm: LinuxMmOps<SieveLruState>): void {
    mm.createList(FIFO_LIST);
    this.hand = null;
  }

  /** Simulator helper: formats trace log for hardware MMU `pte_young` hit. */
  describePteHit(folio: SieveFolio): string {
    return `pte_young set on ${folio.label}; awaits rmap scan at eviction hand`;
  }

  /** Implements `mm/folio.c: folio_mark_accessed()` hook — lockless in-place `visited = true`. */
  folioMarkAccessed(
    folio: SieveFolio,
    mm: LinuxMmOps<SieveLruState>,
    req: PageAccessRequest
  ): PolicyHitResult {
    if (!folio.lruState.visited) {
      folio.lruState.visited = true;
      mm.folioAtomicFlagOp(); // lockless in-place visited=1 (0 lru_lock!)
    }
    return {
      outcome: 'hit',
      detail: `folio_mark_accessed(${req.label}): visited=1 in place (lockless, no list move)`,
    };
  }

  /** Implements `mm/vmscan.c: shrink_lruvec()` hook — sweeps SIEVE hand + eviction-time `folio_referenced()`. */
  shrinkLruvec(mm: LinuxMmOps<SieveLruState>): SieveFolio | null {
    if (mm.listSize(FIFO_LIST) === 0) return null;

    let victim: SieveFolio | null = null;
    mm.listWalk(
      FIFO_LIST,
      {
        direction: 'tail_to_head',
        startFrom: this.hand,
        wrap: true,
        maxSteps: mm.capacity * 4 + 8,
      },
      (node) => {
        // Short-circuit FD visited bit before paying an eviction-time rmap walk
        if (node.lruState.visited) {
          node.lruState.visited = false;
          mm.recordPromotion(true);
          return true;
        }
        if (mm.folioReferenced(node)) {
          mm.recordPromotion(false);
          return true;
        }

        // Advance hand to prev node (toward head) before unlinking victim
        this.hand = node.lru.prev;
        mm.listDel(node);
        victim = node;
        return false;
      }
    );

    if (victim) return victim;
    const fb = mm.listTail(FIFO_LIST);
    if (fb) {
      this.hand = fb.lru.prev;
      mm.listDel(fb);
    }
    return fb;
  }

  /** Implements `mm/folio.c: folio_add_lru()` hook — inserts new folio at FIFO head (`visited = false`). */
  folioAddLru(
    folio: SieveFolio,
    _shadow: ShadowEntry<never> | undefined,
    mm: LinuxMmOps<SieveLruState>,
    req: PageAccessRequest,
    evicted: SieveFolio | null
  ): FolioAddResult<SieveLruState> {
    const lruState: SieveLruState = { visited: false };
    folio.lruState = lruState;
    mm.listAdd(FIFO_LIST, folio); // FIFO head insert (auto-charges lru_lock)
    return {
      lruState,
      isRefault: false,
      detail: `MISS ${req.label} → FIFO head (V=0)${evicted ? `, hand evicted ${evicted.label}` : ''}`,
    };
  }

  /** Reports `visited == true` folios as Active and `visited == false` as Inactive. */
  getActiveInactiveCounts(mm: LinuxMmOps<SieveLruState>): { active: number; inactive: number } {
    let active = 0;
    let inactive = 0;
    for (const f of mm.folios()) {
      if (f.lruState.visited) active++;
      else inactive++;
    }
    return { active, inactive };
  }

  /** Simulator UI adapter: snapshots FIFO queue and current SIEVE hand position. */
  getVisualSnapshot(mm: LinuxMmOps<SieveLruState>): SieveSnapshot {
    const entries = mm.listSnapshot(FIFO_LIST);
    const handIndex =
      this.hand !== null
        ? entries.findIndex((n) => n.pageId === this.hand!.pageId)
        : entries.length - 1;
    const effectiveHandIdx = handIndex >= 0 ? handIndex : entries.length - 1;

    return {
      kind: 'sieve',
      handIndex: effectiveHandIdx,
      entries: entries.map((n, i) => ({
        pageId: n.pageId,
        label: n.label,
        tag: n.tag,
        visited: n.lruState.visited,
        pteAccessed: n.pteYoung,
        isHand: i === effectiveHandIdx,
        accessCount: n.accessCount,
        justHit: n.justHit,
        justInserted: n.justInserted,
      })),
    };
  }
}

export class SieveAlgorithm extends LinuxMMModel<SieveLruState, never> {
  constructor(capacity: number, options?: AlgoOptions) {
    super(new SievePolicy(), capacity, options);
  }

  override getVisualSnapshot(): SieveSnapshot {
    return super.getVisualSnapshot() as SieveSnapshot;
  }
}
