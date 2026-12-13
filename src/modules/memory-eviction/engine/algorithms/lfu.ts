import {
  LinuxMMModel,
  type Folio,
  type FolioAddResult,
  type LinuxMmOps,
  type LruPolicy,
  type PolicyHitResult,
  type ShadowEntry,
} from '../mm';
import type { AlgoOptions, LfuSnapshot, PageAccessRequest } from '../types';

/**
 * Plain Least Frequently Used (LFU) policy plugged into `LinuxMMModel`.
 *
 * - Backed by a single `LinuxMMModel` doubly-linked `LruList` (`lfu_list`) — no auxiliary heap!
 * - On FD hit (`folio_mark_accessed`), increments `freq` and moves folio to head (`mm.listMove`,
 *   charging hot-path `lruvec->lru_lock` +10 for LRU tie-breaking).
 * - On eviction (`shrink_lruvec`), MUST walk `lfu_list` via `mm.listWalk()` to find the oldest
 *   minimum-frequency folio — explicitly exposing LFU's O(N) scan cost (`PGSCAN` += N)!
 */

const LFU_LIST = 'lfu_list';

interface LfuLruState {
  freq: number;
  rmapReferenced: boolean;
}

type LfuFolio = Folio<LfuLruState>;

export class LfuPolicy implements LruPolicy<LfuLruState, never> {
  readonly id = 'lfu' as const;
  readonly supportsWalkMm = false;
  readonly usesShadowXarray = false;

  /** Initializes single LFU `struct list_head` (`lruvec_init` hook). */
  reset(mm: LinuxMmOps<LfuLruState>): void {
    mm.createList(LFU_LIST);
  }

  /** Simulator helper: formats trace log for hardware MMU `pte_young` hit. */
  describePteHit(folio: LfuFolio): string {
    return `pte_young set on ${folio.label} (freq=${folio.lruState.freq}); awaits rmap at eviction`;
  }

  /** Implements `mm/folio.c: folio_mark_accessed()` hook — increments `freq` and moves to MRU head. */
  folioMarkAccessed(
    folio: LfuFolio,
    mm: LinuxMmOps<LfuLruState>,
    req: PageAccessRequest
  ): PolicyHitResult {
    const oldFreq = folio.lruState.freq;
    folio.lruState.freq = oldFreq + 1;
    // Move to MRU head for LRU tie-breaking among equal-freq folios (auto-charges hit-path lru_lock)
    mm.listMove(folio, LFU_LIST);
    mm.recordPromotion(false);
    return {
      outcome: 'hit_promote',
      detail: `folio_mark_accessed(${req.label}): freq ${oldFreq}→${folio.lruState.freq} (no decay)`,
    };
  }

  /** Implements `mm/vmscan.c: shrink_lruvec()` hook — O(N) scan for oldest min-freq + `folio_referenced()`. */
  shrinkLruvec(mm: LinuxMmOps<LfuLruState>): LfuFolio | null {
    if (mm.listSize(LFU_LIST) === 0) return null;

    return mm.withLruLock(() => {
      let guard = 0;
      while (guard++ < mm.capacity * 4 + 8) {
        // O(N) list scan from tail -> head to find the oldest minimum-frequency folio!
        let minFolio: LfuFolio | null = null;
        let minFreq = Infinity;
        mm.listWalk(LFU_LIST, { direction: 'tail_to_head' }, (folio) => {
          if (folio.lruState.freq < minFreq) {
            minFreq = folio.lruState.freq;
            minFolio = folio;
          }
          return true;
        });

        const candidate = minFolio as LfuFolio | null;
        if (!candidate) return null;

        // Eviction-time folio_referenced() (2-look rule; sticky pte_young yields at most +1)
        if (mm.folioReferenced(candidate)) {
          if (candidate.lruState.rmapReferenced) {
            candidate.lruState.freq++;
            mm.recordPromotion(false);
          } else {
            candidate.lruState.rmapReferenced = true;
          }
          mm.listMove(candidate, LFU_LIST);
          continue;
        }

        mm.listDel(candidate);
        return candidate;
      }

      const fb = mm.listTail(LFU_LIST);
      if (fb) mm.listDel(fb);
      return fb;
    });
  }

  /** Implements `mm/folio.c: folio_add_lru()` hook — inserts new folio with `freq = 1`. */
  folioAddLru(
    folio: LfuFolio,
    _shadow: ShadowEntry<never> | undefined,
    mm: LinuxMmOps<LfuLruState>,
    req: PageAccessRequest,
    evicted: LfuFolio | null
  ): FolioAddResult<LfuLruState> {
    const lruState: LfuLruState = { freq: 1, rmapReferenced: false };
    folio.lruState = lruState;
    mm.listAdd(LFU_LIST, folio);
    return {
      lruState,
      isRefault: false,
      detail: `MISS ${req.label} → freq=1${evicted ? `, evicted ${evicted.label} (freq=${evicted.lruState.freq})` : ''}`,
    };
  }

  /** Reports `freq >= 2` folios as Active and `freq == 1` as Inactive. */
  getActiveInactiveCounts(mm: LinuxMmOps<LfuLruState>): { active: number; inactive: number } {
    let active = 0;
    let inactive = 0;
    for (const f of mm.folios()) {
      if (f.lruState.freq >= 2) active++;
      else inactive++;
    }
    return { active, inactive };
  }

  /** Simulator UI adapter: snapshots LFU folios grouped into descending frequency buckets. */
  getVisualSnapshot(mm: LinuxMmOps<LfuLruState>): LfuSnapshot {
    const all = mm.listSnapshot(LFU_LIST);
    const grouped = new Map<number, LfuFolio[]>();
    let minFreq = Infinity;
    for (const f of all) {
      const freq = f.lruState.freq;
      if (freq < minFreq) minFreq = freq;
      let bucket = grouped.get(freq);
      if (!bucket) {
        bucket = [];
        grouped.set(freq, bucket);
      }
      bucket.push(f);
    }
    const freqs = Array.from(grouped.keys()).sort((a, b) => b - a);
    return {
      kind: 'lfu',
      minFreq: minFreq === Infinity ? 0 : minFreq,
      buckets: freqs.map((freq) => ({
        freq,
        entries: (grouped.get(freq) ?? []).map((n) => ({
          pageId: n.pageId,
          label: n.label,
          tag: n.tag,
          freq: n.lruState.freq,
          pteAccessed: n.pteYoung,
          accessCount: n.accessCount,
          justHit: n.justHit,
          justInserted: n.justInserted,
        })),
      })),
    };
  }
}

export class LfuAlgorithm extends LinuxMMModel<LfuLruState, never> {
  constructor(capacity: number, options?: AlgoOptions) {
    super(new LfuPolicy(), capacity, options);
  }

  override getVisualSnapshot(): LfuSnapshot {
    return super.getVisualSnapshot() as LfuSnapshot;
  }
}
