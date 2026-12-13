import {
  LruList,
  type ListHeadLink,
  type ListWalkDirection,
  type ListableItem,
} from '../structs/list';
import { ShadowXArray } from '../structs/xarray';
import type {
  AccessChannel,
  AlgoId,
  AlgoMetrics,
  AlgoOptions,
  AlgoVisualSnapshot,
  CacheAlgorithm,
  LruPageType,
  PageAccessRequest,
  PhysicalFrameSnapshot,
  SimEventLog,
  StepOutcome,
  WorkloadTag,
} from '../types';
import {
  SimulatedPageTable,
  type MappedFolioTarget,
  type PageTableStats,
} from './pageTable';
import { isHotTag, VmstatTracker } from './vmstat';

/**
 * Resident folio managed by `LinuxMMModel` inside each policy's isolated Arena sandbox.
 *
 * Models Linux `struct folio`:
 * - Every simulated folio is a fixed 4 KiB order-0 page (`folio_nr_pages(folio) == 1`),
 *   and memory-pressure reclaim always targets evicting 1 folio to satisfy 1 allocation.
 * - Core VM / MMU fields (`pageId`, `channel`, `lruType`, hardware `pteYoung` mirror)
 *   and intrusive doubly-linked list hook (`lru: struct list_head`) are owned by `LinuxMMModel`.
 * - Policy-private metadata (`lruState`) is owned by the plugged-in `LruPolicy`.
 */
export interface Folio<TState = unknown>
  extends ListableItem<Folio<TState>>,
    MappedFolioTarget {
  readonly pageId: number;
  /** Physical Page Frame Number (`0 .. capacity - 1`) in `LinuxMMModel`'s physical RAM array */
  readonly pfn: number;
  label: string;
  tag: WorkloadTag;
  channel: AccessChannel;
  readonly lruType: LruPageType;
  readahead: boolean;
  /** Mirror of `SimulatedPte.young` (`pte_young`) inside `SimulatedPageTable` */
  pteYoung: boolean;
  /** Intrusive doubly-linked list links (`folio->lru`) managed by `LruList` */
  readonly lru: ListHeadLink<Folio<TState>>;
  lastTouchStep: number;
  lastOutcome: StepOutcome;
  replacedLabel?: string;
  accessCount: number;
  justHit: boolean;
  justPromoted: boolean;
  justInserted: boolean;
  /** Policy-private LRU metadata (`folio->flags` bits) */
  lruState: TState;
}

/**
 * Non-resident shadow entry stored in `ShadowXArray` (`mapping->i_pages`) upon eviction.
 * Policies that discard shadow info simply omit `workingsetEviction()`.
 */
export interface ShadowEntry<TShadow = unknown> {
  readonly evictedAtStep: number;
  readonly lruType: LruPageType;
  readonly payload: TShadow;
}

export interface ListWalkOptions<TState = unknown> {
  direction?: ListWalkDirection;
  /** Optional starting cursor folio inside the list (e.g. SIEVE eviction hand) */
  startFrom?: Folio<TState> | null;
  /** Wrap around past head/tail back to the opposite end */
  wrap?: boolean;
  /** Safety iteration cap */
  maxSteps?: number;
  /**
   * True when scanning an Active list for demotion (`shrink_active_list()` -> `PGREFILL`),
   * false/omitted for reclaim scans (`PGSCAN`). Both charge `COST_SCAN = 1` per folio visited.
   */
  isRefill?: boolean;
}

/**
 * Shared Linux MM services exposed by `LinuxMMModel` to each plugged-in `LruPolicy`.
 */
export interface LinuxMmOps<TState = unknown> {
  readonly capacity: number;
  readonly swappiness: number;
  readonly enableShadowRefault: boolean;
  readonly residentCount: number;
  readonly shadowCount: number;

  // --- Decoupled Doubly-Linked List (`struct list_head`) Helpers ---
  createList(listId: string): void;
  listSize(listId: string): number;
  listHead(listId: string): Folio<TState> | null;
  listTail(listId: string): Folio<TState> | null;
  /** `list_add()` — insert at head (auto-acquires `lruvec->lru_lock` if not already held). */
  listAdd(listId: string, folio: Folio<TState>): void;
  /** `list_add_tail()` — insert at tail (auto-acquires `lruvec->lru_lock` if not already held). */
  listAddTail(listId: string, folio: Folio<TState>): void;
  /** `list_del()` — unlink from its current list (auto-acquires `lruvec->lru_lock` if not held). */
  listDel(folio: Folio<TState>): void;
  /** `list_move()` — unlink & insert at target head (auto-acquires `lruvec->lru_lock` if not held). */
  listMove(folio: Folio<TState>, targetListId: string): void;
  /** `list_move_tail()` — unlink & insert at target tail (auto-acquires `lruvec->lru_lock` if not held). */
  listMoveTail(folio: Folio<TState>, targetListId: string): void;

  /**
   * Acquire `lruvec->lru_lock` (`lruvec_lock_irq()`, `COST_LRU_LOCK = 10`) once across a
   * compound batch operation. Inner list operations reuse the held lock without double-charging.
   */
  withLruLock<R>(fn: () => R): R;

  /**
   * Composed list-walk helper (`list_walk`).
   *
   * NOTE (Kernel Fidelity): Real Linux reclaim uses a 3-stage isolate-then-walk pipeline:
   *   1. `isolate_lru_folios()` snips a `MIN_LRU_BATCH` off `lruvec` under `lruvec->lru_lock`.
   *   2. Reclaim drops the lock and processes / rmaps the isolated batch.
   *   3. `move_folios_to_lru()` re-acquires `lruvec->lru_lock` to return surviving folios.
   * This helper is a composed abstraction of that walk that omits the temporary isolation
   * staging list while letting `LinuxMMModel` automatically charge `lruvec->lru_lock` (+10)
   * and per-folio `PGSCAN` / `PGREFILL` (+1 per visited folio).
   */
  listWalk(
    listId: string,
    options: ListWalkOptions<TState>,
    visitor: (folio: Folio<TState>) => boolean | void
  ): number;

  /** Read-only snapshot of a list's folios (head -> tail) for UI visualization (0 scan/lock cost). */
  listSnapshot(listId: string): Folio<TState>[];

  // --- Simulated Page Table & Reverse Mapping Interfaces ---
  /** `folio_mapped()` — true if the folio currently has a present PTE in `SimulatedPageTable`. */
  isMapped(folio: Folio<TState>): boolean;

  /**
   * `mm/rmap.c: folio_referenced()` — pure reverse-mapping lookup (`folio -> SimulatedPte`).
   * Charges `COST_RMAP = 10` when mapped (0 for unmapped FD folios).
   * Optional `lruGenLookAround` scans same-PMD siblings (`COST_SCAN = 1` each, 0 extra rmap).
   */
  folioReferenced(
    folio: Folio<TState>,
    lruGenLookAround?: (neighbor: Folio<TState>) => void
  ): boolean;

  /**
   * `mm/vmscan.c: walk_mm()` — forward PMD-by-PMD Page Table aging sweep (`COST_SCAN = 1` per PTE).
   * Only policies with `supportsWalkMm = true` (MGLRU-FG & Mainline MGLRU) can invoke it.
   */
  walkMm(visitor: (folio: Folio<TState>) => void): number;

  // --- Lockless Atomic & Event Counters ---
  folioAtomicFlagOp(): void;
  recordPromotion(isLazy?: boolean): void;
  recordRefault(): void;
  recordAgingCycle(): void;
  markAgedThisStep(): void;
  folios(): IterableIterator<Folio<TState>>;
}

export interface PolicyHitResult {
  outcome: StepOutcome;
  detail: string;
}

export interface FolioAddResult<TState> {
  lruState: TState;
  isRefault: boolean;
  justPromoted?: boolean;
  detailSuffix?: string;
  detail?: string;
}

/**
 * Pluggable page eviction / LRU policy sub-component running inside a `LinuxMMModel` sandbox.
 */
export interface LruPolicy<TState = unknown, TShadow = unknown> {
  readonly id: AlgoId;
  readonly supportsWalkMm: boolean;
  readonly usesShadowXarray: boolean;

  reset(mm: LinuxMmOps<TState>): void;
  onStepStart?(): void;

  /** Hotness Source #1 — VFS `mm/swap.c: folio_mark_accessed()` on buffered `read()`/`write()` hits. */
  folioMarkAccessed(
    folio: Folio<TState>,
    mm: LinuxMmOps<TState>,
    req: PageAccessRequest
  ): PolicyHitResult;

  /** Format policy-specific trace message when CPU MMU sets `pte_young` in `SimulatedPageTable`. */
  describePteHit(folio: Folio<TState>): string;

  /** Optional pre-reclaim hook on a miss (e.g. ARC adjusting `p` on a B1/B2 ghost hit). */
  beforeShrinkLruvec?(req: PageAccessRequest, mm: LinuxMmOps<TState>): void;

  /** Eviction signal under memory pressure (`mm/vmscan.c: shrink_lruvec()`). */
  shrinkLruvec(
    mm: LinuxMmOps<TState>,
    step: number,
    req: PageAccessRequest
  ): Folio<TState> | null;

  /** Optional `mm/workingset.c: workingset_eviction()` hook. Omit to discard XArray shadows. */
  workingsetEviction?(
    evicted: Folio<TState>,
    mm: LinuxMmOps<TState>
  ): TShadow | undefined;

  /** Optional post-eviction hook called after `LinuxMMModel` unmaps the victim and packs shadow. */
  afterEvict?(
    evicted: Folio<TState>,
    mm: LinuxMmOps<TState>,
    step: number
  ): void;

  /** `mm/swap.c: folio_add_lru()` + `mm/workingset.c: workingset_refault()`. */
  folioAddLru(
    folio: Folio<TState>,
    shadow: ShadowEntry<TShadow> | undefined,
    mm: LinuxMmOps<TState>,
    req: PageAccessRequest,
    evicted: Folio<TState> | null
  ): FolioAddResult<TState>;

  /** Optional manual aging trigger (`mm/vmscan.c: try_to_inc_max_seq()`) for MGLRU policies. */
  tryToIncMaxSeq?(
    mm: LinuxMmOps<TState>,
    step: number,
    reason?: string
  ): SimEventLog | null;

  getActiveInactiveCounts(mm: LinuxMmOps<TState>): { active: number; inactive: number };
  getVisualSnapshot(mm: LinuxMmOps<TState>): AlgoVisualSnapshot;
}

/**
 * Sandboxed Linux MM Model (`LinuxMMModel`).
 *
 * Composes Layer 1 (`LruList`, `ShadowXArray`) and Layer 2 (`SimulatedPageTable`, `VmstatTracker`)
 * to host any Layer 3 `LruPolicy` in isolation.
 *
 * Deliberate simulation trade-offs vs real Linux kernel:
 * 1. Fixed 4 KiB order-0 folios & 1-for-1 reclaim (`nr_to_reclaim = 1`; omits `nr_to_scan`,
 *    `SWAP_CLUSTER_MAX`, temporary isolation lists, and `kswapd`/watermark threads).
 * 2. Supported RAM sizes are `{64, 128, 256}` pages with fixed `MIN_LRU_BATCH = 16`.
 * 3. No per-CPU `folio_batch` (`cpu_fbatches.lru_add`): sync `read()` folios have their refs
 *    restored/set BEFORE `lru_gen_add_folio()`; readahead folios enter the LRU first and receive
 *    `folio_mark_accessed()` when consumed later.
 * 4. Flat `ShadowXArray(capacity * 6)` FIFO: treats every evicted folio as retaining a shadow
 *    entry up to 6× RAM, omitting per-inode 64-slot `xa_node` grouping, `workingset_shadow_shrinker`,
 *    `bucket_order` quantization, and unlink/truncate shadow drops.
 * 5. Single-threaded, single `lruvec`, single `zone`, single `SimulatedPageTable` (`PMD = 8` PTEs,
 *    no Bloom filter), clean-only synchronously evictable folios, no `madvise()` (`MADV_*` / VMA
 *    recency advice) hints, and infinite swap when `swappiness > 0`.
 */
export class LinuxMMModel<TState = unknown, TShadow = unknown> implements CacheAlgorithm {
  readonly id: AlgoId;
  capacity: number;

  private readonly policy: LruPolicy<TState, TShadow>;
  private swappiness: number;
  private enableShadowRefault: boolean;

  private pageCache = new Map<number, Folio<TState>>();
  /** Physical DRAM page frame array (`pfn -> resident Folio | null`) */
  private physicalFrames: Array<Folio<TState> | null> = [];
  /** LIFO free PFN stack (mirrors Linux per-CPU hot `pcp` page allocator: recently freed PFN reused first) */
  private freePfns: number[] = [];
  private lists = new Map<string, LruList<Folio<TState>>>();
  private pageTable = new SimulatedPageTable<Folio<TState>>();
  private shadows: ShadowXArray<ShadowEntry<TShadow>>;
  private vmstat = new VmstatTracker();
  private agedThisStep = false;

  private lruLockDepth = 0;
  private inHitPath = false;

  private readonly mmOps: LinuxMmOps<TState>;

  constructor(
    policy: LruPolicy<TState, TShadow>,
    capacity: number,
    options?: AlgoOptions
  ) {
    this.policy = policy;
    this.id = policy.id;
    this.capacity = capacity;
    this.swappiness = options?.swappiness ?? 60;
    this.enableShadowRefault = options?.enableShadowRefault ?? true;
    this.shadows = new ShadowXArray<ShadowEntry<TShadow>>(capacity * 6);

    const self = this;
    this.mmOps = {
      get capacity() {
        return self.capacity;
      },
      get swappiness() {
        return self.swappiness;
      },
      get enableShadowRefault() {
        return self.enableShadowRefault;
      },
      get residentCount() {
        return self.pageCache.size;
      },
      get shadowCount() {
        return self.shadows.size;
      },
      createList(listId) {
        self.createList(listId);
      },
      listSize(listId) {
        return self.lists.get(listId)?.length ?? 0;
      },
      listHead(listId) {
        return self.lists.get(listId)?.head ?? null;
      },
      listTail(listId) {
        return self.lists.get(listId)?.tail ?? null;
      },
      listAdd(listId, folio) {
        self.listAdd(listId, folio);
      },
      listAddTail(listId, folio) {
        self.listAddTail(listId, folio);
      },
      listDel(folio) {
        self.listDel(folio);
      },
      listMove(folio, targetListId) {
        self.listMove(folio, targetListId);
      },
      listMoveTail(folio, targetListId) {
        self.listMoveTail(folio, targetListId);
      },
      withLruLock(fn) {
        return self.withLruLock(fn);
      },
      listWalk(listId, options, visitor) {
        return self.listWalk(listId, options, visitor);
      },
      listSnapshot(listId) {
        return self.lists.get(listId)?.toArray() ?? [];
      },
      isMapped(folio) {
        return self.pageTable.isMapped(folio.pageId);
      },
      folioReferenced(folio, lruGenLookAround) {
        return self.folioReferenced(folio, lruGenLookAround);
      },
      walkMm(visitor) {
        return self.walkMm(visitor);
      },
      folioAtomicFlagOp() {
        self.vmstat.atomicOps++;
      },
      recordPromotion(isLazy = false) {
        self.vmstat.promotions++;
        if (isLazy) self.vmstat.lazyPromotions++;
      },
      recordRefault() {
        self.vmstat.refaults++;
      },
      recordAgingCycle() {
        self.vmstat.agingCycles++;
      },
      markAgedThisStep() {
        self.agedThisStep = true;
      },
      folios() {
        return self.pageCache.values();
      },
    };

    this.reset(capacity, options);
  }

  /** Simulator helper: reinitializes `struct lruvec`, physical PFN array, Page Table, XArray, and policy state. */
  reset(capacity: number, options?: AlgoOptions): void {
    this.capacity = capacity;
    if (options?.enableShadowRefault !== undefined) {
      this.enableShadowRefault = options.enableShadowRefault;
    }
    if (options?.swappiness !== undefined) {
      this.swappiness = options.swappiness;
    }
    for (const list of this.lists.values()) {
      list.clear();
    }
    this.lists.clear();
    this.pageCache.clear();
    this.physicalFrames = new Array<Folio<TState> | null>(capacity).fill(null);
    this.freePfns = Array.from({ length: capacity }, (_, i) => capacity - 1 - i);
    this.pageTable.clear();
    this.shadows.reset(capacity * 6);
    this.vmstat.reset();
    this.agedThisStep = false;
    this.lruLockDepth = 0;
    this.inHitPath = false;
    this.policy.reset(this.mmOps);
  }

  /** Simulator helper: clears per-step UI highlight flags before each memory access. */
  private clearStepFlags(): void {
    this.agedThisStep = false;
    this.policy.onStepStart?.();
    for (const f of this.pageCache.values()) {
      f.justHit = false;
      f.justPromoted = false;
      f.justInserted = false;
    }
  }

  // ==================== List & Automatic Lock Enforcement ====================

  /** Mimics `INIT_LIST_HEAD()` — registers a named `struct list_head` inside `lruvec`. */
  private createList(listId: string): void {
    if (!this.lists.has(listId)) {
      this.lists.set(listId, new LruList<Folio<TState>>(listId));
    }
  }

  /** Internal helper: looks up or initializes a named `struct list_head`. */
  private requireList(listId: string): LruList<Folio<TState>> {
    let list = this.lists.get(listId);
    if (!list) {
      list = new LruList<Folio<TState>>(listId);
      this.lists.set(listId, list);
    }
    return list;
  }

  /** Mimics `mm/memcontrol.c: lruvec_lock_irq()` / `lruvec_unlock_irq()` (`COST_LRU_LOCK = 10` per outer acquire). */
  private withLruLock<R>(fn: () => R): R {
    const acquiredHere = this.lruLockDepth === 0;
    if (acquiredHere) {
      this.vmstat.lockAcquires++;
      if (this.inHitPath) {
        this.vmstat.hitLockAcquires++;
      }
    }
    this.lruLockDepth++;
    try {
      return fn();
    } finally {
      this.lruLockDepth--;
    }
  }

  /** Mimics `include/linux/list.h: list_add()` under `lruvec->lru_lock`. */
  private listAdd(listId: string, folio: Folio<TState>): void {
    this.withLruLock(() => {
      if (folio.lru.listId !== null) {
        this.lists.get(folio.lru.listId)?.remove(folio);
      }
      this.requireList(listId).addHead(folio);
    });
  }

  /** Mimics `include/linux/list.h: list_add_tail()` under `lruvec->lru_lock`. */
  private listAddTail(listId: string, folio: Folio<TState>): void {
    this.withLruLock(() => {
      if (folio.lru.listId !== null) {
        this.lists.get(folio.lru.listId)?.remove(folio);
      }
      this.requireList(listId).addTail(folio);
    });
  }

  /** Mimics `include/linux/list.h: list_del()` under `lruvec->lru_lock`. */
  private listDel(folio: Folio<TState>): void {
    this.withLruLock(() => {
      if (folio.lru.listId !== null) {
        this.lists.get(folio.lru.listId)?.remove(folio);
      }
    });
  }

  /** Mimics `include/linux/list.h: list_move()` under `lruvec->lru_lock`. */
  private listMove(folio: Folio<TState>, targetListId: string): void {
    this.withLruLock(() => {
      if (folio.lru.listId !== null) {
        this.lists.get(folio.lru.listId)?.remove(folio);
      }
      this.requireList(targetListId).addHead(folio);
    });
  }

  /** Mimics `include/linux/list.h: list_move_tail()` under `lruvec->lru_lock`. */
  private listMoveTail(folio: Folio<TState>, targetListId: string): void {
    this.withLruLock(() => {
      if (folio.lru.listId !== null) {
        this.lists.get(folio.lru.listId)?.remove(folio);
      }
      this.requireList(targetListId).addTail(folio);
    });
  }

  /** Composed abstraction of `isolate_lru_folios()` + `list_for_each_entry_safe()` + `move_folios_to_lru()`. */
  private listWalk(
    listId: string,
    options: ListWalkOptions<TState>,
    visitor: (folio: Folio<TState>) => boolean | void
  ): number {
    const list = this.lists.get(listId);
    if (!list || list.length === 0) return 0;

    const dir = options.direction ?? 'tail_to_head';
    const isRefill = options.isRefill ?? false;

    return this.withLruLock(() =>
      list.walkSafe(
        dir,
        (folio) => {
          if (isRefill) {
            this.vmstat.refilled++;
          } else {
            this.vmstat.scanned++;
          }
          return visitor(folio);
        },
        {
          startFrom: options.startFrom,
          wrap: options.wrap,
          maxSteps: options.maxSteps,
        }
      )
    );
  }

  // ==================== Page Table & RMAP Bridge ====================

  /** Mimics `mm/rmap.c: folio_referenced()` + optional `mm/vmscan.c: lru_gen_look_around()`. */
  private folioReferenced(
    folio: Folio<TState>,
    lruGenLookAround?: (neighbor: Folio<TState>) => void
  ): boolean {
    const res = this.pageTable.folioReferenced(folio, lruGenLookAround);
    if (res.wasMapped) {
      this.vmstat.rmapWalks++;
      this.vmstat.ptScans += res.lookaroundChecked;
      this.vmstat.lookaroundHits += res.lookaroundYoung;
    }
    return res.wasYoung;
  }

  /** Mimics `mm/vmscan.c: walk_mm()` — forward Page Table aging walk (Bloom filter omitted). */
  private walkMm(visitor: (folio: Folio<TState>) => void): number {
    if (!this.policy.supportsWalkMm) {
      throw new Error(`Policy "${this.id}" does not support LinuxMMModel walkMm()`);
    }
    const res = this.pageTable.walkMm(visitor);
    this.vmstat.ptScans += res.ptesChecked;
    this.vmstat.ptWalkYoung += res.youngFound;
    return res.youngFound;
  }

  // ==================== Read-Only Sandbox Inspection ====================

  get supportsWalkMm(): boolean {
    return this.policy.supportsWalkMm;
  }

  get usesShadowXarray(): boolean {
    return this.policy.usesShadowXarray;
  }

  get residentCount(): number {
    return this.pageCache.size;
  }

  get shadowCount(): number {
    return this.shadows.size;
  }

  get listCount(): number {
    return this.lists.size;
  }

  getPageTableStats(): PageTableStats {
    return this.pageTable.getStats();
  }

  // ==================== Core Access & Reclaim Loop ====================

  /**
   * Mimics a single page access through the Linux MM stack:
   * - Resident mapped hit: CPU MMU sets sticky `pte_young` (0 software cost).
   * - Resident FD hit: `mm/filemap.c: filemap_read()` -> `mm/folio.c: folio_mark_accessed()`.
   * - Cache miss: `shrink_lruvec()` reclaim -> `try_to_unmap()` -> `workingset_eviction()` ->
   *   `xa_store()` shadow -> `alloc_folio()` -> `workingset_refault()` + `folio_add_lru()`.
   */
  access(req: PageAccessRequest): SimEventLog {
    this.clearStepFlags();
    const existing = this.pageCache.get(req.pageId);

    if (existing) {
      this.vmstat.recordAccess(req.pageId, req.tag, true);
      existing.tag = req.tag;
      existing.channel = req.channel;
      existing.lastTouchStep = req.step;
      existing.accessCount++;
      existing.justHit = true;

      // HOTNESS SOURCE #2 — HARDWARE MMU / TLB FAST PATH (zero policy code, zero lock/scan cost!)
      if (req.channel === 'mapped') {
        this.pageTable.installOrTouch(existing);
        existing.lastOutcome = 'hit_pte_mark';
        return {
          step: req.step,
          algoId: this.id,
          pageId: req.pageId,
          pageLabel: req.label,
          channel: req.channel,
          outcome: 'hit_pte_mark',
          detail: this.policy.describePteHit(existing),
        };
      }

      // HOTNESS SOURCE #1 — VFS `folio_mark_accessed()` (any list mutation auto-charges hitLock!)
      this.inHitPath = true;
      let res: PolicyHitResult;
      try {
        res = this.policy.folioMarkAccessed(existing, this.mmOps, req);
      } finally {
        this.inHitPath = false;
      }
      existing.lastOutcome = res.outcome;
      return {
        step: req.step,
        algoId: this.id,
        pageId: req.pageId,
        pageLabel: req.label,
        channel: req.channel,
        outcome: res.outcome,
        detail: res.detail,
      };
    }

    // CACHE MISS: page fault or filemap_add_folio()
    this.vmstat.recordAccess(req.pageId, req.tag, false);

    this.policy.beforeShrinkLruvec?.(req, this.mmOps);

    // 1. Memory-pressure eviction signal (`shrink_lruvec()`)
    let evicted: Folio<TState> | null = null;
    while (this.pageCache.size >= this.capacity) {
      const victim = this.policy.shrinkLruvec(this.mmOps, req.step, req);
      if (!victim) break;
      if (victim.lru.listId !== null) {
        this.lists.get(victim.lru.listId)?.remove(victim);
      }
      this.pageTable.unmap(victim.pageId);
      this.pageCache.delete(victim.pageId);
      if (victim.pfn >= 0 && victim.pfn < this.physicalFrames.length) {
        this.physicalFrames[victim.pfn] = null;
        this.freePfns.push(victim.pfn);
      }
      this.vmstat.evictions++;
      if (victim.lruType === 'anon') {
        this.vmstat.anonEvictions++;
      } else {
        this.vmstat.fileEvictions++;
      }
      evicted = victim;

      if (this.policy.workingsetEviction) {
        const payload = this.policy.workingsetEviction(victim, this.mmOps);
        if (this.enableShadowRefault && payload !== undefined) {
          this.shadows.store(victim.pageId, {
            evictedAtStep: req.step,
            lruType: victim.lruType,
            payload,
          });
        }
      }

      this.policy.afterEvict?.(victim, this.mmOps, req.step);
    }

    // 2. XArray shadow lookup (`workingset_refault`)
    const shadow = this.enableShadowRefault ? this.shadows.take(req.pageId) : undefined;

    // 3. Allocate new resident folio into a physical PFN & install Page Table PTE if mapped
    const pfn = this.freePfns.pop() ?? 0;
    const lruType: LruPageType = req.lruType === 'anon' ? 'anon' : 'file';
    const folio: Folio<TState> = {
      pageId: req.pageId,
      pfn,
      label: req.label,
      tag: req.tag,
      channel: req.channel,
      lruType,
      readahead: Boolean(req.readahead),
      pteYoung: req.channel === 'mapped',
      lru: { listId: null, prev: null, next: null },
      lastTouchStep: req.step,
      lastOutcome: 'miss',
      replacedLabel: evicted?.label,
      accessCount: 1,
      justHit: false,
      justPromoted: false,
      justInserted: true,
      lruState: undefined as unknown as TState,
    };

    if (req.channel === 'mapped') {
      this.pageTable.installOrTouch(folio);
    }

    const addRes = this.policy.folioAddLru(folio, shadow, this.mmOps, req, evicted);
    folio.lruState = addRes.lruState;
    folio.lastOutcome = addRes.isRefault ? 'refault' : 'miss';
    if (addRes.justPromoted) {
      folio.justPromoted = true;
    }
    this.pageCache.set(req.pageId, folio);
    if (pfn >= 0 && pfn < this.physicalFrames.length) {
      this.physicalFrames[pfn] = folio;
    }

    const detail =
      addRes.detail ??
      `${addRes.isRefault ? 'REFAULT' : 'MISS'} ${req.label}${addRes.detailSuffix ? ` ${addRes.detailSuffix}` : ''}${evicted ? `, evicted ${evicted.label}` : ''}`;

    return {
      step: req.step,
      algoId: this.id,
      pageId: req.pageId,
      pageLabel: req.label,
      channel: req.channel,
      outcome: addRes.isRefault ? 'refault' : 'miss',
      evictedPageId: evicted?.pageId,
      evictedLabel: evicted?.label,
      aged: this.agedThisStep || undefined,
      detail,
    };
  }

  /** Mimics `mm/vmscan.c: try_to_inc_max_seq()` manual aging trigger (sysfs `/sys/kernel/mm/lru_gen/`). */
  triggerAging(step: number, reason = 'manual aging walk'): SimEventLog | null {
    if (!this.policy.tryToIncMaxSeq) return null;
    this.clearStepFlags();
    return this.policy.tryToIncMaxSeq(this.mmOps, step, reason);
  }

  getMetrics(): AlgoMetrics {
    let hotRes = 0;
    let anonRes = 0;
    let fileRes = 0;
    for (const f of this.pageCache.values()) {
      if (isHotTag(f.tag)) hotRes++;
      if (f.lruType === 'anon') anonRes++;
      else fileRes++;
    }
    const { active, inactive } = this.policy.getActiveInactiveCounts(this.mmOps);
    return this.vmstat.snapshot(
      active,
      inactive,
      hotRes,
      anonRes,
      fileRes,
      this.pageTable.getStats()
    );
  }

  getVisualSnapshot(): AlgoVisualSnapshot {
    return this.policy.getVisualSnapshot(this.mmOps);
  }

  getPhysicalFrames(): Array<PhysicalFrameSnapshot | null> {
    return this.physicalFrames.map((f) =>
      f
        ? {
            pfn: f.pfn,
            pageId: f.pageId,
            label: f.label,
            tag: f.tag,
            lruType: f.lruType,
            channel: f.channel,
            pteYoung: f.pteYoung,
            accessCount: f.accessCount,
            lastTouchStep: f.lastTouchStep,
            lastOutcome: f.lastOutcome,
            replacedLabel: f.replacedLabel,
          }
        : null
    );
  }
}
