import {
  LinuxMMModel,
  type FolioAddResult,
  type LinuxMmOps,
  type LruPolicy,
  type PolicyHitResult,
  type ShadowEntry,
} from '../../mm';
import type {
  AlgoOptions,
  MglruFgRdSnapshot,
  PageAccessRequest,
  SimEventLog,
} from '../../types';
import { folio_mark_accessed } from '../mglru_fg/folio';
import { buildMglruFgSnapshot } from '../mglru_fg/index';
import { lru_gen_add_folio, lru_refs_is_active, lruvec_type_size } from '../mglru_fg/mm_inline';
import {
  FG_GEN_LIST,
  LRU_GEN_ANON,
  LRU_GEN_FILE,
  MAX_NR_GENS,
  MIN_NR_GENS,
  type FgFolio,
  type FgPolicyState,
  type LruGenType,
} from '../mglru_fg/state';
import { try_to_inc_max_seq, try_to_shrink_lruvec } from '../mglru_fg/vmscan';
import {
  createFgRdLruvec,
  lru_gen_eviction,
  lru_gen_refault,
  lru_gen_type_tail_size,
  type FgRdLruvec,
  type FgRdShadowPayload,
} from './workingset';

/**
 * Linux MGLRU-FGRD (`17a88c294e73` + `61e848965d00`) `LruPolicy` adapter.
 *
 * Composes directly onto `mglru_fg/`'s `mm_inline.ts` and `vmscan.ts` (mirroring the Linux kernel
 * patch series where RD modifies `mm/workingset.c` + minimal `mm/vmscan.c` hooks on top of MGLRU-FG),
 * guaranteeing zero drift between `MGLRU-FG` and `MGLRU-FGRD`.
 */
export class MglruFgRdPolicy implements LruPolicy<FgPolicyState, FgRdShadowPayload> {
  readonly id = 'mglru_fg_rd' as const;
  readonly supportsWalkMm = true;
  readonly usesShadowXarray = true;

  private lruvec: FgRdLruvec = createFgRdLruvec();

  /** Mimics `mm/vmscan.c: lru_gen_init_lruvec()` — creates all 8 `[type][gen]` `struct list_head`s. */
  reset(mm: LinuxMmOps<FgPolicyState>): void {
    this.lruvec = createFgRdLruvec();
    for (const t of [LRU_GEN_ANON, LRU_GEN_FILE] as LruGenType[]) {
      for (let g = 0; g < MAX_NR_GENS; g++) {
        mm.createList(FG_GEN_LIST[t][g]);
      }
    }
  }

  onStepStart(): void {
    this.lruvec.agedThisStep = false;
    this.lruvec.pteWalkedCount = 0;
  }

  describePteHit(folio: FgFolio): string {
    return `pte_young set on ${folio.label} (gen ${folio.lruState.flagGen}, refs=${folio.lruState.refs}); awaits walk_mm()`;
  }

  folioMarkAccessed(
    folio: FgFolio,
    mm: LinuxMmOps<FgPolicyState>,
    req: PageAccessRequest
  ): PolicyHitResult {
    return folio_mark_accessed(this.lruvec, folio, mm, req);
  }

  shrinkLruvec(mm: LinuxMmOps<FgPolicyState>, step: number): FgFolio | null {
    return try_to_shrink_lruvec(this.lruvec, mm, step);
  }

  workingsetEviction(evicted: FgFolio): FgRdShadowPayload {
    return lru_gen_eviction(this.lruvec, evicted);
  }

  /**
   * Mimics `mm/filemap.c: filemap_add_folio()` + `mm/folio.c: folio_add_lru()` + `filemap_read()`
   * with RD `lru_gen_refault()` (no `folio_batch` deferred drain).
   */
  folioAddLru(
    folio: FgFolio,
    shadow: ShadowEntry<FgRdShadowPayload> | undefined,
    mm: LinuxMmOps<FgPolicyState>,
    req: PageAccessRequest
  ): FolioAddResult<FgPolicyState> {
    const type = folio.lruType === 'anon' ? LRU_GEN_ANON : LRU_GEN_FILE;
    folio.lruState = { type, listGen: -1, flagGen: -1, refs: 0, activeHint: false };

    const ref = lru_gen_refault(this.lruvec, folio, shadow, mm);
    const restoredRefs = folio.lruState.refs;

    if (req.channel === 'fd' && !req.readahead) {
      folio_mark_accessed(this.lruvec, folio, mm, req);
    }

    const isSwapcache = type === LRU_GEN_ANON && Boolean(shadow);
    const initialGen = lru_gen_add_folio(this.lruvec, folio, mm, isSwapcache);

    if (req.channel === 'fd' && req.readahead) {
      folio_mark_accessed(this.lruvec, folio, mm, req);
    }

    let detailSuffix: string;
    if (ref.activated) {
      detailSuffix = `-> gen ${folio.lruState.flagGen} (RD ACTIVATE d=${ref.distance}<t/2=${Math.floor(ref.tail / MIN_NR_GENS)}|ws, refs ${restoredRefs}→${folio.lruState.refs})`;
    } else if (ref.gentleRestored) {
      detailSuffix = `-> gen ${folio.lruState.flagGen} (RD RESTORE outer tail d=${ref.distance}<t=${ref.tail}, refs ${restoredRefs}→${folio.lruState.refs})`;
    } else if (ref.stalled) {
      detailSuffix = `-> gen ${folio.lruState.flagGen} (RD STALLED d=${ref.distance}>=t=${ref.tail}, stalled=${this.lruvec.stalled_refaults[type]})`;
    } else if (ref.isRefault) {
      detailSuffix = `-> gen ${folio.lruState.flagGen} (RD feedback d=${ref.distance}, tail=${ref.tail}, refs=${folio.lruState.refs})`;
    } else {
      detailSuffix = `-> gen ${folio.lruState.flagGen} (${type === LRU_GEN_ANON ? 'anon' : 'file'}, refs=${folio.lruState.refs})`;
    }

    return {
      lruState: folio.lruState,
      isRefault: ref.isRefault,
      justPromoted: ref.activated || folio.lruState.flagGen !== initialGen,
      detailSuffix,
    };
  }

  tryToIncMaxSeq(
    mm: LinuxMmOps<FgPolicyState>,
    step: number,
    reason = 'manual aging walk'
  ): SimEventLog {
    try_to_inc_max_seq(this.lruvec, mm.swappiness, mm, step, reason);
    const activeMin = Math.min(
      this.lruvec.min_seq[LRU_GEN_FILE],
      lruvec_type_size(mm, LRU_GEN_ANON) > 0
        ? this.lruvec.min_seq[LRU_GEN_ANON]
        : this.lruvec.min_seq[LRU_GEN_FILE]
    );
    return {
      step,
      algoId: this.id,
      pageId: -1,
      pageLabel: 'AGE',
      channel: 'mapped',
      outcome: 'hit_pte_mark',
      aged: true,
      detail: `inc_max_seq(): seq [${activeMin}..${this.lruvec.max_seq}], walked ${this.lruvec.pteWalkedCount} PTEs (${reason})`,
    };
  }

  getActiveInactiveCounts(mm: LinuxMmOps<FgPolicyState>): { active: number; inactive: number } {
    let active = 0;
    let inactive = 0;
    for (const f of mm.folios()) {
      if (lru_refs_is_active(f.lruState.refs)) active++;
      else inactive++;
    }
    return { active, inactive };
  }

  getVisualSnapshot(mm: LinuxMmOps<FgPolicyState>): MglruFgRdSnapshot {
    const lv = this.lruvec;
    return {
      ...buildMglruFgSnapshot(lv, mm),
      kind: 'mglru_fg_rd',
      rd: {
        evictions: lv.evictions,
        tailSize: lru_gen_type_tail_size(lv, LRU_GEN_FILE),
        anonTailSize: lru_gen_type_tail_size(lv, LRU_GEN_ANON),
        rdActivations: lv.rdActivations,
        rdGentleRestores: lv.rdGentleRestores,
        rdStalledCount: lv.stalled_refaults[LRU_GEN_FILE] + lv.stalled_refaults[LRU_GEN_ANON],
        rdThrashAges: lv.rdThrashAges,
        rdNonRecentFeedback: lv.rdNonRecentFeedback,
        rdStaleRejected: lv.rdStaleRejected,
        lastRefaultDistance: lv.lastRefaultDistance,
        lastRefaultTail: lv.lastRefaultTail,
        lastRefaultActivated: lv.lastRefaultActivated,
        lastRefaultRestored: lv.lastRefaultRestored,
      },
    };
  }
}

export class MglruFgRdAlgorithm extends LinuxMMModel<FgPolicyState, FgRdShadowPayload> {
  constructor(capacity: number, options?: AlgoOptions) {
    super(new MglruFgRdPolicy(), capacity, options);
  }

  override getVisualSnapshot(): MglruFgRdSnapshot {
    return super.getVisualSnapshot() as MglruFgRdSnapshot;
  }
}
