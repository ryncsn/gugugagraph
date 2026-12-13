import {
  LinuxMMModel,
  type Folio,
  type FolioAddResult,
  type LinuxMmOps,
  type LruPolicy,
  type PolicyHitResult,
  type ShadowEntry,
} from '../mm';
import type { AlgoOptions, ArcSnapshot, PageAccessRequest, WorkloadTag } from '../types';

/**
 * Adaptive Replacement Cache (ARC — Megiddo & Modha 2003, used in OpenZFS)
 * plugged into `LinuxMMModel`.
 *
 * - Resident queues `t1` and `t2` are `LinuxMMModel` doubly-linked `LruList`s.
 * - Ghost metadata (`b1`, `b2`) is non-resident policy state (discards Linux XArray shadows).
 * - FD read() hits (`folio_mark_accessed`) call `mm.listMove()` (auto-charges hot-path `lru_lock`).
 * - Reclaim (`REPLACE`) walks `t1`/`t2` tails via `mm.listWalk()` and checks `mm.folioReferenced()`.
 */

const T1_LIST = 'arc_t1';
const T2_LIST = 'arc_t2';

interface ArcLruState {
  list: 't1' | 't2';
  rmapReferenced: boolean;
}

interface ArcGhostNode {
  pageId: number;
  label: string;
  tag: WorkloadTag;
  accessCount: number;
}

type ArcFolio = Folio<ArcLruState>;

export class ArcPolicy implements LruPolicy<ArcLruState, never> {
  readonly id = 'arc' as const;
  readonly supportsWalkMm = false;
  readonly usesShadowXarray = false;

  private p = 0;
  private b1: ArcGhostNode[] = [];
  private b2: ArcGhostNode[] = [];
  private lastGhostHit?: 'b1' | 'b2';

  private pendingGhost: {
    which: 'b1' | 'b2';
    oldP: number;
    node: ArcGhostNode;
  } | null = null;
  private pendingDropT1NoB1 = false;

  /** Initializes ARC `T1`/`T2` lists (`lruvec_init` hook) and ghost rings `B1`/`B2`. */
  reset(mm: LinuxMmOps<ArcLruState>): void {
    mm.createList(T1_LIST);
    mm.createList(T2_LIST);
    this.p = 0;
    this.b1 = [];
    this.b2 = [];
    this.lastGhostHit = undefined;
    this.pendingGhost = null;
    this.pendingDropT1NoB1 = false;
  }

  /** Simulator helper: clears per-step ghost hit badge. */
  onStepStart(): void {
    this.lastGhostHit = undefined;
  }

  /** Simulator helper: formats trace log for hardware MMU `pte_young` hit. */
  describePteHit(folio: ArcFolio): string {
    return `pte_young set on ${folio.label} (in ${folio.lruState.list.toUpperCase()}, p=${this.p}); awaits rmap at REPLACE`;
  }

  /** Implements `mm/folio.c: folio_mark_accessed()` hook — promotes T1->T2 or refreshes T2 MRU. */
  folioMarkAccessed(
    folio: ArcFolio,
    mm: LinuxMmOps<ArcLruState>,
    req: PageAccessRequest
  ): PolicyHitResult {
    this.lastGhostHit = undefined;
    if (folio.lruState.list === 't1') {
      folio.lruState.list = 't2';
      mm.listMove(folio, T2_LIST); // auto-charges hit-path lruvec->lru_lock (+10)
      mm.recordPromotion(false);
      return {
        outcome: 'hit_promote',
        detail: `HIT in T1: ${req.label} promoted T1 → T2 MRU (p=${this.p})`,
      };
    }

    mm.listMove(folio, T2_LIST); // auto-charges hit-path lruvec->lru_lock (+10)
    return {
      outcome: 'hit',
      detail: `HIT in T2: ${req.label} refreshed to T2 MRU (p=${this.p})`,
    };
  }

  /** Pre-reclaim ghost lookup (`B1`/`B2` hit adapts target `p` before `shrink_lruvec()`). */
  beforeShrinkLruvec(req: PageAccessRequest, mm: LinuxMmOps<ArcLruState>): void {
    this.lastGhostHit = undefined;
    this.pendingGhost = null;
    this.pendingDropT1NoB1 = false;
    const c = mm.capacity;
    const t1Len = mm.listSize(T1_LIST);
    const t2Len = mm.listSize(T2_LIST);

    const idxB1 = this.b1.findIndex((n) => n.pageId === req.pageId);
    if (idxB1 >= 0) {
      const delta =
        this.b1.length >= this.b2.length
          ? 1
          : Math.max(1, Math.floor(this.b2.length / Math.max(1, this.b1.length)));
      const oldP = this.p;
      this.p = Math.min(c, this.p + delta);
      const [node] = this.b1.splice(idxB1, 1);
      this.pendingGhost = { which: 'b1', oldP, node };
      this.lastGhostHit = 'b1';
      return;
    }

    const idxB2 = this.b2.findIndex((n) => n.pageId === req.pageId);
    if (idxB2 >= 0) {
      const delta =
        this.b2.length >= this.b1.length
          ? 1
          : Math.max(1, Math.floor(this.b1.length / Math.max(1, this.b2.length)));
      const oldP = this.p;
      this.p = Math.max(0, this.p - delta);
      const [node] = this.b2.splice(idxB2, 1);
      this.pendingGhost = { which: 'b2', oldP, node };
      this.lastGhostHit = 'b2';
      return;
    }

    const l1Len = t1Len + this.b1.length;
    if (l1Len >= c) {
      if (t1Len < c) {
        this.b1.pop();
      } else {
        this.pendingDropT1NoB1 = true;
      }
    } else if (l1Len < c) {
      const total = t1Len + t2Len + this.b1.length + this.b2.length;
      if (total >= 2 * c) {
        this.b2.pop();
      }
    }
  }

  /** Implements `mm/vmscan.c: shrink_lruvec()` hook via ARC `REPLACE()` + eviction-time `folio_referenced()`. */
  shrinkLruvec(mm: LinuxMmOps<ArcLruState>): ArcFolio | null {
    if (mm.listSize(T1_LIST) + mm.listSize(T2_LIST) === 0) return null;

    return mm.withLruLock(() => {
      const inB2 = this.pendingGhost?.which === 'b2';
      let victim: ArcFolio | null = null;

      // Case 4A special case: |T1| == C -> discard T1 LRU without pushing into B1
      if (this.pendingDropT1NoB1 && mm.listSize(T1_LIST) === mm.capacity) {
        this.pendingDropT1NoB1 = false;
        mm.listWalk(T1_LIST, { direction: 'tail_to_head' }, (cand) => {
          if (mm.folioReferenced(cand)) {
            if (cand.lruState.rmapReferenced) {
              cand.lruState.list = 't2';
              mm.listMove(cand, T2_LIST);
              mm.recordPromotion(false);
              return mm.listSize(T1_LIST) === mm.capacity;
            } else {
              cand.lruState.rmapReferenced = true;
              mm.listMove(cand, T1_LIST);
              return true;
            }
          }
          mm.listDel(cand);
          victim = cand;
          return false;
        });
        if (victim) return victim;
      }

      let guard = 0;
      while (!victim && guard++ < mm.capacity * 4 + 8) {
        const t1Len = mm.listSize(T1_LIST);
        const t2Len = mm.listSize(T2_LIST);
        const pickT1 = t1Len > 0 && (t1Len > this.p || (inB2 && t1Len === this.p));
        const fromT1 = pickT1 || t2Len === 0;
        const srcList = fromT1 ? T1_LIST : T2_LIST;
        if (mm.listSize(srcList) === 0) break;

        mm.listWalk(srcList, { direction: 'tail_to_head', maxSteps: 1 }, (candidate) => {
          if (mm.folioReferenced(candidate)) {
            if (candidate.lruState.rmapReferenced || !fromT1) {
              candidate.lruState.rmapReferenced = true;
              candidate.lruState.list = 't2';
              mm.listMove(candidate, T2_LIST);
              mm.recordPromotion(false);
            } else {
              candidate.lruState.rmapReferenced = true;
              mm.listMove(candidate, T1_LIST);
            }
            return false;
          }

          mm.listDel(candidate);
          const ghost: ArcGhostNode = {
            pageId: candidate.pageId,
            label: candidate.label,
            tag: candidate.tag,
            accessCount: candidate.accessCount,
          };
          if (fromT1) {
            this.b1.unshift(ghost);
          } else {
            this.b2.unshift(ghost);
          }
          victim = candidate;
          return false;
        });
      }

      if (victim) return victim;
      const fb = mm.listTail(T1_LIST) ?? mm.listTail(T2_LIST);
      if (fb) mm.listDel(fb);
      return fb;
    });
  }

  /** Implements `mm/folio.c: folio_add_lru()` hook — inserts ghost hits into T2, cold misses into T1. */
  folioAddLru(
    folio: ArcFolio,
    _shadow: ShadowEntry<never> | undefined,
    mm: LinuxMmOps<ArcLruState>,
    req: PageAccessRequest,
    evicted: ArcFolio | null
  ): FolioAddResult<ArcLruState> {
    const ghost = this.pendingGhost;
    this.pendingGhost = null;
    this.pendingDropT1NoB1 = false;

    if (ghost) {
      folio.accessCount = ghost.node.accessCount + 1;
      const lruState: ArcLruState = { list: 't2', rmapReferenced: false };
      folio.lruState = lruState;
      mm.listAdd(T2_LIST, folio);
      mm.recordRefault();
      const bias = ghost.which === 'b1' ? '+recency' : '+frequency';
      return {
        lruState,
        isRefault: true,
        detail: `GHOST HIT ${ghost.which.toUpperCase()} (${req.label}): p ${ghost.oldP}→${this.p} (${bias}), inserted T2${evicted ? `, evicted ${evicted.label}` : ''}`,
      };
    }

    const lruState: ArcLruState = { list: 't1', rmapReferenced: false };
    folio.lruState = lruState;
    mm.listAdd(T1_LIST, folio);
    return {
      lruState,
      isRefault: false,
      detailSuffix: `→ T1 MRU (p=${this.p})`,
    };
  }

  /** Reports `T2` as Active and `T1` as Inactive for `NR_ACTIVE`/`NR_INACTIVE` telemetry. */
  getActiveInactiveCounts(mm: LinuxMmOps<ArcLruState>): { active: number; inactive: number } {
    return { active: mm.listSize(T2_LIST), inactive: mm.listSize(T1_LIST) };
  }

  /** Simulator UI adapter: snapshots ARC `T1`, `T2`, `B1`, `B2`, and adaptive target `p`. */
  getVisualSnapshot(mm: LinuxMmOps<ArcLruState>): ArcSnapshot {
    const mapResident = (list: ArcFolio[], kind: 't1' | 't2') =>
      list.map((n) => ({
        pageId: n.pageId,
        label: n.label,
        tag: n.tag,
        list: kind,
        pteAccessed: n.pteYoung,
        accessCount: n.accessCount,
        justHit: n.justHit,
        justInserted: n.justInserted,
      }));
    const mapGhost = (list: ArcGhostNode[], kind: 'b1' | 'b2') =>
      list.map((n) => ({
        pageId: n.pageId,
        label: n.label,
        tag: n.tag,
        list: kind,
        pteAccessed: false,
        accessCount: n.accessCount,
        justHit: false,
        justInserted: false,
      }));

    return {
      kind: 'arc',
      p: this.p,
      capacity: mm.capacity,
      t1: mapResident(mm.listSnapshot(T1_LIST), 't1'),
      t2: mapResident(mm.listSnapshot(T2_LIST), 't2'),
      b1: mapGhost(this.b1, 'b1'),
      b2: mapGhost(this.b2, 'b2'),
      lastGhostHit: this.lastGhostHit,
    };
  }
}

export class ArcAlgorithm extends LinuxMMModel<ArcLruState, never> {
  constructor(capacity: number, options?: AlgoOptions) {
    super(new ArcPolicy(), capacity, options);
  }

  override getVisualSnapshot(): ArcSnapshot {
    return super.getVisualSnapshot() as ArcSnapshot;
  }
}
