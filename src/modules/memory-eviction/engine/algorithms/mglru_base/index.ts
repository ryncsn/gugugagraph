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
  LruPageType,
  MglruBaseSnapshot,
  MglruFolioSnapshot,
  PageAccessRequest,
  SimEventLog,
} from '../../types';
import { folio_add_lru, folio_mark_accessed } from './folio';
import {
  lru_gen_from_seq,
  lru_gen_is_active,
  lru_hist_from_seq,
  lru_tier_from_refs,
  lruvec_type_size,
} from './mm_inline';
import {
  BASE_GEN_LIST,
  BASE_LRU_GEN_ANON,
  BASE_LRU_GEN_FILE,
  BASE_MAX_NR_GENS,
  BASE_MIN_NR_GENS,
  createBaseLruvec,
  type BaseFolio,
  type BaseGenType,
  type BaseLruvec,
  type BasePolicyState,
  type BaseShadowPayload,
} from './state';
import { try_to_inc_max_seq, try_to_shrink_lruvec } from './vmscan';
import { lru_gen_eviction } from './workingset';

export { lru_tier_from_refs as lruTierFromRefsBase } from './mm_inline';

/**
 * Standalone Mainline Linux MGLRU (`f6d850656980^`) `LruPolicy` adapter.
 * Delegates all MM logic to kernel-mirrored modules: `mm_inline.ts`, `workingset.ts`, `folio.ts`, `vmscan.ts`.
 */
export class MglruBasePolicy implements LruPolicy<BasePolicyState, BaseShadowPayload> {
  readonly id = 'mglru_base' as const;
  readonly supportsWalkMm = true;
  readonly usesShadowXarray = true;

  private lruvec: BaseLruvec = createBaseLruvec();

  /** Mimics `mm/vmscan.c: lru_gen_init_lruvec()` — creates all 8 `[type][gen]` `struct list_head`s. */
  reset(mm: LinuxMmOps<BasePolicyState>): void {
    this.lruvec = createBaseLruvec();
    for (const t of [BASE_LRU_GEN_ANON, BASE_LRU_GEN_FILE] as BaseGenType[]) {
      for (let g = 0; g < BASE_MAX_NR_GENS; g++) {
        mm.createList(BASE_GEN_LIST[t][g]);
      }
    }
  }

  /** Simulator helper: clears per-step aging telemetry flags. */
  onStepStart(): void {
    this.lruvec.agedThisStep = false;
    this.lruvec.pteWalkedCount = 0;
  }

  /** Simulator helper: formats trace log for hardware MMU `pte_young` hit. */
  describePteHit(folio: BaseFolio): string {
    return `pte_young set on ${folio.label} (gen ${folio.lruState.flagGen}, WS=${folio.lruState.workingset ? 1 : 0}); awaits walk_mm()`;
  }

  /** Adapter -> `f6d850656980^:mm/folio.c:452 folio_mark_accessed()` (`lru_gen_inc_refs()`). */
  folioMarkAccessed(
    folio: BaseFolio,
    mm: LinuxMmOps<BasePolicyState>,
    req: PageAccessRequest
  ): PolicyHitResult {
    return folio_mark_accessed(folio, mm, req);
  }

  /** Adapter -> `f6d850656980^:mm/vmscan.c: try_to_shrink_lruvec()`. */
  shrinkLruvec(mm: LinuxMmOps<BasePolicyState>, step: number): BaseFolio | null {
    return try_to_shrink_lruvec(this.lruvec, mm, step);
  }

  /** Adapter -> `f6d850656980^:mm/workingset.c:235 lru_gen_eviction()`. */
  workingsetEviction(evicted: BaseFolio): BaseShadowPayload {
    return lru_gen_eviction(this.lruvec, evicted);
  }

  /** Adapter -> `f6d850656980^:mm/filemap.c: filemap_add_folio()` + `mm/folio.c:497 folio_add_lru()`. */
  folioAddLru(
    folio: BaseFolio,
    shadow: ShadowEntry<BaseShadowPayload> | undefined,
    mm: LinuxMmOps<BasePolicyState>,
    req: PageAccessRequest
  ): FolioAddResult<BasePolicyState> {
    const { isRefault, targetGen } = folio_add_lru(this.lruvec, folio, shadow, mm, req);
    const st = folio.lruState;
    return {
      lruState: st,
      isRefault,
      detailSuffix: isRefault
        ? `-> gen ${targetGen} (WS=${st.workingset ? 1 : 0}, refs=${st.refs})`
        : `-> gen ${targetGen} (${st.type === BASE_LRU_GEN_ANON ? 'anon' : req.readahead ? 'ra-file' : 'sync-file'}, refs=${st.refs})`,
    };
  }

  /** Adapter -> `f6d850656980^:mm/vmscan.c: try_to_inc_max_seq()`. */
  tryToIncMaxSeq(
    mm: LinuxMmOps<BasePolicyState>,
    step: number,
    reason = 'manual aging walk'
  ): SimEventLog {
    try_to_inc_max_seq(this.lruvec, mm.swappiness, mm, step, reason);
    const activeMin = Math.min(
      this.lruvec.min_seq[BASE_LRU_GEN_FILE],
      lruvec_type_size(mm, BASE_LRU_GEN_ANON) > 0
        ? this.lruvec.min_seq[BASE_LRU_GEN_ANON]
        : this.lruvec.min_seq[BASE_LRU_GEN_FILE]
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

  /** Mimics upstream `NR_ACTIVE_*` / `NR_INACTIVE_*` via `lru_gen_is_active()` (top 2 gens). */
  getActiveInactiveCounts(
    mm: LinuxMmOps<BasePolicyState>
  ): { active: number; inactive: number } {
    let active = 0;
    let inactive = 0;
    for (const f of mm.folios()) {
      if (lru_gen_is_active(this.lruvec, f.lruState.flagGen)) active++;
      else inactive++;
    }
    return { active, inactive };
  }

  /** Simulator UI adapter: builds read-only snapshot of Mainline MGLRU generations and PID counters. */
  getVisualSnapshot(mm: LinuxMmOps<BasePolicyState>): MglruBaseSnapshot {
    const lv = this.lruvec;
    const fileCount = lruvec_type_size(mm, BASE_LRU_GEN_FILE);
    const anonCount = lruvec_type_size(mm, BASE_LRU_GEN_ANON);
    const hasAnon = anonCount > 0;
    const minVisibleSeq = hasAnon
      ? Math.min(lv.min_seq[BASE_LRU_GEN_ANON], lv.min_seq[BASE_LRU_GEN_FILE])
      : lv.min_seq[BASE_LRU_GEN_FILE];
    const nrGens = Math.min(BASE_MAX_NR_GENS, lv.max_seq - minVisibleSeq + 1);
    let stickyWorkingsetCount = 0;
    for (const f of mm.folios()) {
      if (f.lruState.workingset) stickyWorkingsetCount++;
    }

    const mapFolio = (
      f: BaseFolio,
      seq: number,
      offset: number,
      baseMinSeq: number,
      spanGens: number,
      seqForGen: Map<number, number>
    ): MglruFolioSnapshot => {
      const st = f.lruState;
      const flagSeq = seqForGen.get(st.flagGen) ?? seq;
      const flagAge = Math.max(0, Math.min(spanGens - 1, flagSeq - baseMinSeq));
      return {
        pageId: f.pageId,
        label: f.label,
        tag: f.tag,
        channel: f.channel,
        lruType: (st.type === BASE_LRU_GEN_ANON ? 'anon' : 'file') as LruPageType,
        listGen: st.listGen,
        flagGen: st.flagGen,
        listAge: offset,
        flagAge,
        refs: st.refs,
        tier: lru_tier_from_refs(st.refs, st.workingset),
        workingset: st.workingset,
        referenced: st.refs >= 1,
        activeMetric: lru_gen_is_active(lv, st.flagGen),
        pteAccessed: f.pteYoung,
        lazyPromoted: st.flagGen !== st.listGen,
        lastTouchStep: f.lastTouchStep,
        accessCount: f.accessCount,
        justHit: f.justHit,
        justPromoted: f.justPromoted,
        justInserted: f.justInserted,
      };
    };

    const buildTypeGens = (t: BaseGenType): MglruBaseSnapshot['generations'] => {
      const tMin = lv.min_seq[t];
      const tNrGens = Math.min(BASE_MAX_NR_GENS, Math.max(1, lv.max_seq - tMin + 1));
      const tSeqForGen = new Map<number, number>();
      for (let s = tMin; s <= lv.max_seq; s++) {
        tSeqForGen.set(lru_gen_from_seq(s), s);
      }
      const lanes: MglruBaseSnapshot['generations'] = [];
      for (let offset = 0; offset < tNrGens; offset++) {
        const seq = tMin + offset;
        const genIdx = lru_gen_from_seq(seq);
        const listFolios = mm.listSnapshot(BASE_GEN_LIST[t][genIdx]);
        lanes.push({
          seq,
          genIdx,
          ageFromOldest: offset,
          isExpiring: offset < BASE_MIN_NR_GENS,
          isBaseActiveWindow: seq >= lv.max_seq - 1,
          folios: listFolios.map((f) => mapFolio(f, seq, offset, tMin, tNrGens, tSeqForGen)),
        });
      }
      return lanes;
    };

    const fileGenerations = buildTypeGens(BASE_LRU_GEN_FILE);
    const anonGenerations = buildTypeGens(BASE_LRU_GEN_ANON);

    const seqForGen = new Map<number, number>();
    for (let s = minVisibleSeq; s <= lv.max_seq; s++) {
      seqForGen.set(lru_gen_from_seq(s), s);
    }
    const generations: MglruBaseSnapshot['generations'] = [];
    for (let offset = 0; offset < nrGens; offset++) {
      const seq = minVisibleSeq + offset;
      const genIdx = lru_gen_from_seq(seq);
      const combined = [
        ...mm.listSnapshot(BASE_GEN_LIST[BASE_LRU_GEN_FILE][genIdx]),
        ...mm.listSnapshot(BASE_GEN_LIST[BASE_LRU_GEN_ANON][genIdx]),
      ];
      generations.push({
        seq,
        genIdx,
        ageFromOldest: offset,
        isExpiring: offset < BASE_MIN_NR_GENS,
        isBaseActiveWindow: seq >= lv.max_seq - 1,
        folios: combined.map((f) => mapFolio(f, seq, offset, minVisibleSeq, nrGens, seqForGen)),
      });
    }

    const buildPid = (t: BaseGenType): MglruBaseSnapshot['pid'] => {
      const hist = lru_hist_from_seq(lv.min_seq[t]);
      return {
        tierIdx: lv.currentTierIdx[t],
        evictedByTier: [
          lv.evicted[t][hist][0],
          lv.evicted[t][hist][1],
          lv.evicted[t][hist][2],
          lv.evicted[t][hist][3],
        ],
        refaultedByTier: [
          lv.refaulted[t][hist][0],
          lv.refaulted[t][hist][1],
          lv.refaulted[t][hist][2],
          lv.refaulted[t][hist][3],
        ],
        protectedByTier: [
          lv.protected[t][hist][0],
          lv.protected[t][hist][1],
          lv.protected[t][hist][2],
          lv.protected[t][hist][3],
        ],
      };
    };

    return {
      kind: 'mglru_base',
      minSeq: minVisibleSeq,
      minSeqFile: lv.min_seq[BASE_LRU_GEN_FILE],
      minSeqAnon: lv.min_seq[BASE_LRU_GEN_ANON],
      maxSeq: lv.max_seq,
      nrGens,
      maxNrGens: BASE_MAX_NR_GENS,
      maxRefs: 4,
      fileCount,
      anonCount,
      stickyWorkingsetCount,
      generations,
      fileGenerations,
      anonGenerations,
      pid: buildPid(BASE_LRU_GEN_FILE),
      anonPid: buildPid(BASE_LRU_GEN_ANON),
      shadowCount: mm.shadowCount,
      agedThisStep: lv.agedThisStep,
      pteWalkedCount: lv.pteWalkedCount,
      lastAgingStep: lv.lastAgingStep,
      lastAgingReason: lv.lastAgingReason,
    };
  }
}

export class MglruBaseAlgorithm extends LinuxMMModel<BasePolicyState, BaseShadowPayload> {
  constructor(capacity: number, options?: AlgoOptions) {
    super(new MglruBasePolicy(), capacity, options);
  }

  override getVisualSnapshot(): MglruBaseSnapshot {
    return super.getVisualSnapshot() as MglruBaseSnapshot;
  }
}
