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
  MglruFgSnapshot,
  MglruFolioSnapshot,
  PageAccessRequest,
  SimEventLog,
} from '../../types';
import { folio_add_lru, folio_mark_accessed } from './folio';
import {
  lru_gen_from_seq,
  lru_hist_from_seq,
  lru_refs_is_active,
  lru_refs_is_workingset,
  lru_tier_from_refs,
  lruvec_type_size,
} from './mm_inline';
import {
  createFgLruvec,
  FG_GEN_LIST,
  LRU_GEN_ANON,
  LRU_GEN_FILE,
  MAX_NR_GENS,
  MIN_NR_GENS,
  type FgFolio,
  type FgLruvec,
  type FgPolicyState,
  type FgShadowPayload,
  type LruGenType,
} from './state';
import { try_to_inc_max_seq, try_to_shrink_lruvec } from './vmscan';
import { lru_gen_eviction } from './workingset';

export { lru_tier_from_refs as lruTierFromRefsFg } from './mm_inline';
export {
  LRU_REFS_ACTIVATED,
  LRU_REFS_MAX,
  LRU_REFS_PROTECTED,
  LRU_REFS_REFERENCED,
  LRU_REFS_WORKINGSET,
  MAX_NR_GENS,
  MAX_NR_TIERS,
  MIN_NR_GENS,
  NR_HIST_GENS,
} from './state';

/**
 * Standalone Linux MGLRU-FG (`f6d850656980..29d1ecb09844`) `LruPolicy` adapter.
 * Delegates all MM logic to kernel-mirrored modules: `mm_inline.ts`, `workingset.ts`, `folio.ts`, `vmscan.ts`.
 */
export class MglruFgPolicy implements LruPolicy<FgPolicyState, FgShadowPayload> {
  readonly id = 'mglru_fg' as const;
  readonly supportsWalkMm = true;
  readonly usesShadowXarray = true;

  private lruvec: FgLruvec = createFgLruvec();

  /** Mimics `mm/vmscan.c: lru_gen_init_lruvec()` — creates all 8 `[type][gen]` `struct list_head`s. */
  reset(mm: LinuxMmOps<FgPolicyState>): void {
    this.lruvec = createFgLruvec();
    for (const t of [LRU_GEN_ANON, LRU_GEN_FILE] as LruGenType[]) {
      for (let g = 0; g < MAX_NR_GENS; g++) {
        mm.createList(FG_GEN_LIST[t][g]);
      }
    }
  }

  /** Simulator helper: clears per-step aging telemetry flags. */
  onStepStart(): void {
    this.lruvec.agedThisStep = false;
    this.lruvec.pteWalkedCount = 0;
  }

  /** Simulator helper: formats trace log for hardware MMU `pte_young` hit. */
  describePteHit(folio: FgFolio): string {
    return `pte_young set on ${folio.label} (gen ${folio.lruState.flagGen}, refs=${folio.lruState.refs}); awaits walk_mm()`;
  }

  /** Adapter -> `mm/folio.c:392 folio_mark_accessed()` (`folio_inc_lru_refs(folio, 0)`). */
  folioMarkAccessed(
    folio: FgFolio,
    mm: LinuxMmOps<FgPolicyState>,
    req: PageAccessRequest
  ): PolicyHitResult {
    return folio_mark_accessed(this.lruvec, folio, mm, req);
  }

  /** Adapter -> `mm/vmscan.c:5516 try_to_shrink_lruvec()`. */
  shrinkLruvec(mm: LinuxMmOps<FgPolicyState>, step: number): FgFolio | null {
    return try_to_shrink_lruvec(this.lruvec, mm, step);
  }

  /** Adapter -> `mm/workingset.c:241 lru_gen_eviction()`. */
  workingsetEviction(evicted: FgFolio): FgShadowPayload {
    return lru_gen_eviction(this.lruvec, evicted);
  }

  /** Adapter -> `mm/filemap.c: filemap_add_folio()` + `mm/folio.c:438 folio_add_lru()`. */
  folioAddLru(
    folio: FgFolio,
    shadow: ShadowEntry<FgShadowPayload> | undefined,
    mm: LinuxMmOps<FgPolicyState>,
    req: PageAccessRequest
  ): FolioAddResult<FgPolicyState> {
    const { isRefault, restoredRefs, initialGen } = folio_add_lru(
      this.lruvec,
      folio,
      shadow,
      mm,
      req
    );
    const type = folio.lruState.type;
    return {
      lruState: folio.lruState,
      isRefault,
      justPromoted: folio.lruState.flagGen !== initialGen,
      detailSuffix: isRefault
        ? `-> gen ${folio.lruState.flagGen} (restored ${restoredRefs}→refs=${folio.lruState.refs})`
        : `-> gen ${folio.lruState.flagGen} (${type === LRU_GEN_ANON ? 'anon' : 'file'}, refs=${folio.lruState.refs})`,
    };
  }

  /** Adapter -> `mm/vmscan.c:4409 try_to_inc_max_seq()`. */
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

  /** Mimics `NR_ACTIVE_*` / `NR_INACTIVE_*` accounting via `lru_refs_is_active(refs)` (commit `b8cb1ef9ec26`). */
  getActiveInactiveCounts(mm: LinuxMmOps<FgPolicyState>): { active: number; inactive: number } {
    let active = 0;
    let inactive = 0;
    for (const f of mm.folios()) {
      if (lru_refs_is_active(f.lruState.refs)) active++;
      else inactive++;
    }
    return { active, inactive };
  }

  /** Simulator UI adapter: builds read-only snapshot of MGLRU-FG generations and PID counters. */
  getVisualSnapshot(mm: LinuxMmOps<FgPolicyState>): MglruFgSnapshot {
    return buildMglruFgSnapshot(this.lruvec, mm);
  }
}

/** Shared snapshot builder for MGLRU-FG and its RD patch layer (`mglru_fg_rd/`). */
export function buildMglruFgSnapshot(
  lv: FgLruvec,
  mm: LinuxMmOps<FgPolicyState>
): MglruFgSnapshot {
    const fileCount = lruvec_type_size(mm, LRU_GEN_FILE);
    const anonCount = lruvec_type_size(mm, LRU_GEN_ANON);
    const hasAnon = anonCount > 0;
    const minVisibleSeq = hasAnon
      ? Math.min(lv.min_seq[LRU_GEN_ANON], lv.min_seq[LRU_GEN_FILE])
      : lv.min_seq[LRU_GEN_FILE];
    const nrGens = Math.min(MAX_NR_GENS, lv.max_seq - minVisibleSeq + 1);
    let lazyPromotedCount = 0;
    for (const f of mm.folios()) {
      if (f.lruState.flagGen !== f.lruState.listGen) lazyPromotedCount++;
    }

    const mapFolio = (
      f: FgFolio,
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
        lruType: (st.type === LRU_GEN_ANON ? 'anon' : 'file') as LruPageType,
        listGen: st.listGen,
        flagGen: st.flagGen,
        listAge: offset,
        flagAge,
        refs: st.refs,
        tier: lru_tier_from_refs(st.refs),
        workingset: lru_refs_is_workingset(st.refs),
        referenced: (st.refs & 1) !== 0,
        activeMetric: lru_refs_is_active(st.refs),
        pteAccessed: f.pteYoung,
        lazyPromoted: st.flagGen !== st.listGen,
        lastTouchStep: f.lastTouchStep,
        accessCount: f.accessCount,
        justHit: f.justHit,
        justPromoted: f.justPromoted,
        justInserted: f.justInserted,
      };
    };

    const buildTypeGens = (t: LruGenType): MglruFgSnapshot['generations'] => {
      const tMin = lv.min_seq[t];
      const tNrGens = Math.min(MAX_NR_GENS, Math.max(1, lv.max_seq - tMin + 1));
      const tSeqForGen = new Map<number, number>();
      for (let s = tMin; s <= lv.max_seq; s++) {
        tSeqForGen.set(lru_gen_from_seq(s), s);
      }
      const lanes: MglruFgSnapshot['generations'] = [];
      for (let offset = 0; offset < tNrGens; offset++) {
        const seq = tMin + offset;
        const genIdx = lru_gen_from_seq(seq);
        const listFolios = mm.listSnapshot(FG_GEN_LIST[t][genIdx]);
        lanes.push({
          seq,
          genIdx,
          ageFromOldest: offset,
          isExpiring: offset < MIN_NR_GENS,
          isBaseActiveWindow: seq >= lv.max_seq - 1,
          folios: listFolios.map((f) => mapFolio(f, seq, offset, tMin, tNrGens, tSeqForGen)),
        });
      }
      return lanes;
    };

    const fileGenerations = buildTypeGens(LRU_GEN_FILE);
    const anonGenerations = buildTypeGens(LRU_GEN_ANON);

    const seqForGen = new Map<number, number>();
    for (let s = minVisibleSeq; s <= lv.max_seq; s++) {
      seqForGen.set(lru_gen_from_seq(s), s);
    }
    const generations: MglruFgSnapshot['generations'] = [];
    for (let offset = 0; offset < nrGens; offset++) {
      const seq = minVisibleSeq + offset;
      const genIdx = lru_gen_from_seq(seq);
      const combined = [
        ...mm.listSnapshot(FG_GEN_LIST[LRU_GEN_FILE][genIdx]),
        ...mm.listSnapshot(FG_GEN_LIST[LRU_GEN_ANON][genIdx]),
      ];
      generations.push({
        seq,
        genIdx,
        ageFromOldest: offset,
        isExpiring: offset < MIN_NR_GENS,
        isBaseActiveWindow: seq >= lv.max_seq - 1,
        folios: combined.map((f) => mapFolio(f, seq, offset, minVisibleSeq, nrGens, seqForGen)),
      });
    }

    const buildPid = (t: LruGenType): MglruFgSnapshot['pid'] => {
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
      kind: 'mglru_fg',
      minSeq: minVisibleSeq,
      minSeqFile: lv.min_seq[LRU_GEN_FILE],
      minSeqAnon: lv.min_seq[LRU_GEN_ANON],
      maxSeq: lv.max_seq,
      nrGens,
      maxNrGens: MAX_NR_GENS,
      maxRefs: 7,
      fileCount,
      anonCount,
      lazyPromotedCount,
      generations,
      fileGenerations,
      anonGenerations,
      pid: buildPid(LRU_GEN_FILE),
      anonPid: buildPid(LRU_GEN_ANON),
      shadowCount: mm.shadowCount,
      agedThisStep: lv.agedThisStep,
      pteWalkedCount: lv.pteWalkedCount,
      lastAgingStep: lv.lastAgingStep,
      lastAgingReason: lv.lastAgingReason,
    };
}

export class MglruFgAlgorithm extends LinuxMMModel<FgPolicyState, FgShadowPayload> {
  constructor(capacity: number, options?: AlgoOptions) {
    super(new MglruFgPolicy(), capacity, options);
  }

  override getVisualSnapshot(): MglruFgSnapshot {
    return super.getVisualSnapshot() as MglruFgSnapshot;
  }
}
