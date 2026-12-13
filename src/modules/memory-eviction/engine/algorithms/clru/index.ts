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
  ClruSnapshot,
  LruPageType,
  PageAccessRequest,
} from '../../types';
import { folio_add_lru, folio_mark_accessed } from './folio';
import {
  ACTIVE_LIST,
  createClruLruvec,
  INACTIVE_LIST,
  WORKINGSET_ANON,
  WORKINGSET_FILE,
  type ClruFolio,
  type ClruLruState,
  type ClruLruvec,
  type ClruShadowPayload,
} from './state';
import { inactive_is_low, lruvec_type_size, shrink_lruvec } from './vmscan';
import { workingset_eviction } from './workingset';

/**
 * Faithful Classical Linux 4-List Active/Inactive LRU (`f6d850656980^`) `LruPolicy` adapter.
 * Delegates all MM logic to kernel-mirrored modules: `workingset.ts`, `folio.ts`, `vmscan.ts`.
 */
export class ClruPolicy implements LruPolicy<ClruLruState, ClruShadowPayload> {
  readonly id = 'clru' as const;
  readonly supportsWalkMm = false;
  readonly usesShadowXarray = true;

  private lruvec: ClruLruvec = createClruLruvec();

  /** Mimics `mm/mmzone.c: lruvec_init()` — creates the 4 Active/Inactive Anon/File lists. */
  reset(mm: LinuxMmOps<ClruLruState>): void {
    mm.createList(ACTIVE_LIST[WORKINGSET_ANON]);
    mm.createList(INACTIVE_LIST[WORKINGSET_ANON]);
    mm.createList(ACTIVE_LIST[WORKINGSET_FILE]);
    mm.createList(INACTIVE_LIST[WORKINGSET_FILE]);
    this.lruvec = createClruLruvec();
  }

  /** Simulator helper: formats trace log for hardware MMU `pte_young` hit. */
  describePteHit(folio: ClruFolio): string {
    return `pte_young set on ${folio.label} (${folio.lruState.active ? 'Active' : 'Inactive'} ${folio.lruState.type === WORKINGSET_ANON ? 'Anon' : 'File'}); awaits rmap`;
  }

  /** Adapter -> `mm/folio.c:452 folio_mark_accessed()` (non-MGLRU 2-bit state machine). */
  folioMarkAccessed(
    folio: ClruFolio,
    mm: LinuxMmOps<ClruLruState>,
    req: PageAccessRequest
  ): PolicyHitResult {
    return folio_mark_accessed(this.lruvec, folio, mm, req);
  }

  /** Adapter -> `mm/vmscan.c:6283 shrink_lruvec()`. */
  shrinkLruvec(mm: LinuxMmOps<ClruLruState>): ClruFolio | null {
    return shrink_lruvec(this.lruvec, mm);
  }

  /** Adapter -> `mm/workingset.c:395 workingset_eviction()`. */
  workingsetEviction(evicted: ClruFolio): ClruShadowPayload {
    return workingset_eviction(this.lruvec, evicted);
  }

  /** Adapter -> `mm/filemap.c: filemap_add_folio()` + `mm/folio.c:497 folio_add_lru()`. */
  folioAddLru(
    folio: ClruFolio,
    shadow: ShadowEntry<ClruShadowPayload> | undefined,
    mm: LinuxMmOps<ClruLruState>,
    req: PageAccessRequest
  ): FolioAddResult<ClruLruState> {
    const { isRefault } = folio_add_lru(this.lruvec, folio, shadow, mm, req);
    const st = folio.lruState;
    return {
      lruState: st,
      isRefault,
      justPromoted: st.active,
      detailSuffix: isRefault
        ? `→ Active ${st.type === WORKINGSET_ANON ? 'Anon' : 'File'} (WS=${st.workingset ? 1 : 0})`
        : `→ Inactive ${st.type === WORKINGSET_ANON ? 'Anon' : 'File'} (${st.referenced ? 'R=1' : 'R=0'})`,
    };
  }

  /** Mimics `NR_ACTIVE_*` / `NR_INACTIVE_*` counters across the 4 CLRU lists. */
  getActiveInactiveCounts(mm: LinuxMmOps<ClruLruState>): { active: number; inactive: number } {
    return {
      active: mm.listSize(ACTIVE_LIST[WORKINGSET_ANON]) + mm.listSize(ACTIVE_LIST[WORKINGSET_FILE]),
      inactive:
        mm.listSize(INACTIVE_LIST[WORKINGSET_ANON]) + mm.listSize(INACTIVE_LIST[WORKINGSET_FILE]),
    };
  }

  /** Simulator UI adapter: builds read-only snapshot of CLRU Active/Inactive lists and double-rmap stats. */
  getVisualSnapshot(mm: LinuxMmOps<ClruLruState>): ClruSnapshot {
    const mapFolio = (f: ClruFolio) => ({
      pageId: f.pageId,
      label: f.label,
      tag: f.tag,
      channel: f.channel,
      lruType: (f.lruState.type === WORKINGSET_ANON ? 'anon' : 'file') as LruPageType,
      active: f.lruState.active,
      referenced: f.lruState.referenced,
      workingset: f.lruState.workingset,
      pteAccessed: f.pteYoung,
      accessCount: f.accessCount,
      justHit: f.justHit,
      justPromoted: f.justPromoted,
      justInserted: f.justInserted,
    });
    const activeFile = mm.listSnapshot(ACTIVE_LIST[WORKINGSET_FILE]).map(mapFolio);
    const inactiveFile = mm.listSnapshot(INACTIVE_LIST[WORKINGSET_FILE]).map(mapFolio);
    const activeAnon = mm.listSnapshot(ACTIVE_LIST[WORKINGSET_ANON]).map(mapFolio);
    const inactiveAnon = mm.listSnapshot(INACTIVE_LIST[WORKINGSET_ANON]).map(mapFolio);
    const fileInactiveIsLow =
      lruvec_type_size(mm, WORKINGSET_FILE) > 0 && inactive_is_low(mm, WORKINGSET_FILE);
    const anonInactiveIsLow =
      lruvec_type_size(mm, WORKINGSET_ANON) > 0 && inactive_is_low(mm, WORKINGSET_ANON);

    return {
      kind: 'clru',
      active: [...activeFile, ...activeAnon],
      inactive: [...inactiveFile, ...inactiveAnon],
      activeFile,
      inactiveFile,
      activeAnon,
      inactiveAnon,
      inactiveIsLow: fileInactiveIsLow || anonInactiveIsLow,
      fileInactiveIsLow,
      anonInactiveIsLow,
      shrinkActiveRmapWalks: this.lruvec.shrinkActiveRmapWalks,
      shrinkInactiveRmapWalks: this.lruvec.shrinkInactiveRmapWalks,
    };
  }
}

export class ClruAlgorithm extends LinuxMMModel<ClruLruState, ClruShadowPayload> {
  constructor(capacity: number, options?: AlgoOptions) {
    super(new ClruPolicy(), capacity, options);
  }

  override getVisualSnapshot(): ClruSnapshot {
    return super.getVisualSnapshot() as ClruSnapshot;
  }
}
