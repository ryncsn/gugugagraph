export type AlgoId =
  | 'mglru_fg_rd'
  | 'mglru_fg'
  | 'mglru_base'
  | 'clru'
  | 'arc'
  | 'sieve'
  | 'lfu'
  | 'plain_lru'
  | 'mru';

export type AccessChannel = 'fd' | 'mapped';

export type LruPageType = 'file' | 'anon';

export type WorkloadTag = 'hot' | 'warm' | 'cold' | 'scan' | 'exec' | 'phase_a' | 'phase_b';

export interface PageAccessRequest {
  step: number;
  pageId: number;
  label: string;
  channel: AccessChannel;
  tag: WorkloadTag;
  /** File page cache vs Anonymous heap/stack memory (shared max_seq in Linux MGLRU) */
  lruType?: LruPageType;
  /** True for sequential readahead pages (enter LRU with refs=0 before access); false for sync small-file/random read */
  readahead?: boolean;
  phaseLabel?: string;
}

export interface AlgoMeta {
  id: AlgoId;
  name: string;
  shortName: string;
  family: 'Linux Kernel' | 'Adaptive / Scan-Resistant' | 'Classical';
  color: string;
  accentBg: string;
  tagline: string;
  flagsCost: string;
  evictionRule: string;
  /** How this policy observes hardware mapped PTE A-bits inside LinuxMMModel */
  pteCollectMode: 'walk_mm + rmap' | 'rmap only';
  /** How this policy uses non-resident eviction shadow/ghost metadata inside LinuxMMModel */
  shadowMode: 'XArray' | 'B1/B2 ghost' | 'none';
}

export type StepOutcome =
  | 'hit'
  | 'hit_promote'
  | 'hit_overflow_promote'
  | 'hit_pte_mark'
  | 'miss'
  | 'refault';

export interface SimEventLog {
  step: number;
  algoId: AlgoId;
  pageId: number;
  pageLabel: string;
  channel: AccessChannel;
  outcome: StepOutcome;
  evictedPageId?: number;
  evictedLabel?: string;
  aged?: boolean;
  detail: string;
}

export interface AlgoMetrics {
  accesses: number;
  hits: number;
  misses: number;
  hitRate: number; // 0..1
  missRate: number; // 0..1
  /** Effective throughput (normalized IOPS assuming 50:1 disk miss vs RAM hit latency) */
  effectiveIops: number;
  rollingHitRate: number; // last window 0..1
  evictions: number;
  /** Evicted anonymous folios (swap-out / pswpout) */
  anonEvictions: number;
  /** Evicted file-backed page cache folios */
  fileEvictions: number;
  /** Currently resident anonymous folios */
  anonResident: number;
  /** Currently resident file-backed folios */
  fileResident: number;
  refaults: number;
  promotions: number;
  agingCycles: number;
  scanned: number; // PGSCAN: folios walked during reclaim / eviction scans
  refilled: number; // PGREFILL: folios walked during Active -> Inactive demotion (CLRU)
  ptScans: number; // PTEs inspected during forward walk_mm() + lru_gen_look_around()
  activeCount: number; // reported active pages
  inactiveCount: number; // reported inactive pages
  activeRatio: number; // 0..1
  hotResident: number; // pages tagged 'hot' or active phase currently in cache
  hotTotalSeen: number;
  /** Global lruvec->lru_lock / list spinlock acquisitions */
  lockAcquires: number;
  /** Spinlock acquisitions on the hot HIT path (0 for lockless MGLRU-FG, Mainline MGLRU, SIEVE) */
  hitLockAcquires: number;
  /** Lockless per-folio atomic flag updates (try_cmpxchg / visited bit) */
  atomicOps: number;
  /** Promotions performed locklessly without touching linked lists */
  lazyPromotions: number;
  /** Per-folio rmap reverse-mapping lookups (folio_referenced) */
  rmapWalks: number;
  /** Spatially adjacent young sibling PTEs promoted inside the same PMD via lru_gen_look_around() */
  lookaroundHits: number;
  /** Young PTEs swept proactively via forward Page Table walk (walk_mm()) */
  ptWalkYoung: number;
  /** Currently mapped PTEs inside LinuxMMModel's simulated Page Table */
  mappedPtes: number;
  /** Currently populated PMDs inside LinuxMMModel's simulated Page Table */
  pmdCount: number;
  /** Mapped PTEs currently carrying hardware Accessed (A=1) bit waiting for sweep/rmap */
  youngPtes: number;
  /** Weighted kernel MM overhead score: scan×1 + rmap×10 + lru_lock×10 (tracked by LinuxMMModel) */
  costScore: number;
  /** Normalized kernel MM cost per access: costScore / accesses (lower = cheaper & more scalable) */
  costPerOp: number;
  /** Normalized lock+rmap contention rate: (lockAcquires + rmapWalks) / accesses */
  lockRate: number;
}

export interface MglruFolioSnapshot {
  pageId: number;
  label: string;
  tag: WorkloadTag;
  channel: AccessChannel;
  lruType: LruPageType;
  listGen: number; // physical list gen (0..3)
  flagGen: number; // logical gen stored in folio->flags (0..3) - differs on lazy promotion!
  listAge: number; // 0 = oldest (min_seq), up to 3 = youngest (max_seq)
  flagAge: number; // 0 = oldest (min_seq), up to 3 = youngest (max_seq)
  refs: number; // FG: 0..7, Base: 0..4
  tier: number; // 0..3
  workingset: boolean;
  referenced: boolean;
  activeMetric: boolean; // counted as Active in /proc/vmstat
  pteAccessed: boolean; // hardware sticky A-bit waiting for PTE walk
  lazyPromoted: boolean; // flagGen != listGen
  lastTouchStep: number;
  accessCount: number;
  justHit: boolean;
  justPromoted: boolean;
  justInserted: boolean;
}

export interface MglruPidStats {
  tierIdx: number;
  evictedByTier: [number, number, number, number];
  refaultedByTier: [number, number, number, number];
  protectedByTier: [number, number, number, number];
}

export interface MglruGenerationSnapshot {
  seq: number;
  genIdx: number; // seq % 4
  ageFromOldest: number; // 0..nrGens-1
  isExpiring: boolean; // minSeq or minSeq+1
  isBaseActiveWindow: boolean; // maxSeq or maxSeq-1
  folios: MglruFolioSnapshot[];
}

interface MglruCommonSnapshot {
  minSeq: number;
  minSeqFile: number;
  minSeqAnon: number;
  maxSeq: number;
  nrGens: number;
  maxNrGens: number;
  fileCount: number;
  anonCount: number;
  /** Combined generations ordered from oldest (index 0 = minSeq) to youngest (last = maxSeq) */
  generations: MglruGenerationSnapshot[];
  /** Separate LRU_GEN_FILE generation lists (min_seq[FILE]..max_seq) */
  fileGenerations: MglruGenerationSnapshot[];
  /** Separate LRU_GEN_ANON generation lists (min_seq[ANON]..max_seq) */
  anonGenerations: MglruGenerationSnapshot[];
  /** FILE tier PID stats */
  pid: MglruPidStats;
  /** ANON tier PID stats */
  anonPid: MglruPidStats;
  shadowCount: number;
  agedThisStep: boolean;
  pteWalkedCount: number;
  lastAgingStep: number;
  lastAgingReason: string;
}

export interface MglruFgSnapshot extends MglruCommonSnapshot {
  kind: 'mglru_fg';
  maxRefs: 7;
  lazyPromotedCount: number;
}

export interface MglruBaseSnapshot extends MglruCommonSnapshot {
  kind: 'mglru_base';
  maxRefs: 4;
  stickyWorkingsetCount: number;
}

export interface MglruFgRdStats {
  /** Monotonic `lruvec->evictions` counter (advanced ONLY on eviction, never on activation) */
  evictions: number;
  /** Current cold-tail page count for FILE (`lru_gen_type_tail_size(lruvec, FILE)`) */
  tailSize: number;
  /** Current cold-tail page count for ANON (`lru_gen_type_tail_size(lruvec, ANON)`) */
  anonTailSize: number;
  /** Full `PG_active` activations (`distance < tail / MIN_NR_GENS || refs >= 2`) */
  rdActivations: number;
  /** Outer-tail gentle `refs` restores (`tail / MIN_NR_GENS <= distance < tail` with `refs === 1`, no leapfrog) */
  rdGentleRestores: number;
  /** Current window count of blocked in-RAM refaults (`tail <= distance <= total`, resets on gen advance) */
  rdStalledCount: number;
  /** Aging cycles triggered by `lru_gen_stalled()` (`stalled_refaults[type] > nr_young`) */
  rdThrashAges: number;
  /** Non-recent refaults (`!recent && distance <= total`) feeding global `avg_total`/`avg_refaulted` EMA */
  rdNonRecentFeedback: number;
  /** Stale shadows dropped (`!recent && distance > total`) */
  rdStaleRejected: number;
  lastRefaultDistance: number | null;
  lastRefaultTail: number | null;
  lastRefaultActivated: boolean;
  lastRefaultRestored: boolean;
}

export interface MglruFgRdSnapshot extends Omit<MglruFgSnapshot, 'kind'> {
  kind: 'mglru_fg_rd';
  rd: MglruFgRdStats;
}

export type MglruSnapshot = MglruFgSnapshot | MglruFgRdSnapshot | MglruBaseSnapshot;

export interface ClruFolioSnapshot {
  pageId: number;
  label: string;
  tag: WorkloadTag;
  channel: AccessChannel;
  lruType: LruPageType;
  active: boolean;
  referenced: boolean;
  workingset: boolean;
  pteAccessed: boolean;
  accessCount: number;
  justHit: boolean;
  justPromoted: boolean;
  justInserted: boolean;
}

export interface ClruSnapshot {
  kind: 'clru';
  active: ClruFolioSnapshot[]; // combined head (MRU) -> tail (LRU)
  inactive: ClruFolioSnapshot[]; // combined head (MRU) -> tail (LRU)
  /** Separate Linux 4-list LRU split: LRU_ACTIVE_FILE, LRU_INACTIVE_FILE, LRU_ACTIVE_ANON, LRU_INACTIVE_ANON */
  activeFile: ClruFolioSnapshot[];
  inactiveFile: ClruFolioSnapshot[];
  activeAnon: ClruFolioSnapshot[];
  inactiveAnon: ClruFolioSnapshot[];
  inactiveIsLow: boolean;
  fileInactiveIsLow: boolean;
  anonInactiveIsLow: boolean;
  /** CLRU-private double-rmap breakdown: shrink_active_list() vs shrink_inactive_list() */
  shrinkActiveRmapWalks: number;
  shrinkInactiveRmapWalks: number;
}

export interface ArcEntrySnapshot {
  pageId: number;
  label: string;
  tag: WorkloadTag;
  list: 't1' | 't2' | 'b1' | 'b2';
  pteAccessed?: boolean;
  accessCount: number;
  justHit: boolean;
  justInserted: boolean;
}

export interface ArcSnapshot {
  kind: 'arc';
  p: number; // target T1 size (0..capacity)
  capacity: number;
  t1: ArcEntrySnapshot[]; // MRU -> LRU
  t2: ArcEntrySnapshot[]; // MRU -> LRU
  b1: ArcEntrySnapshot[]; // ghost MRU -> LRU
  b2: ArcEntrySnapshot[]; // ghost MRU -> LRU
  lastGhostHit?: 'b1' | 'b2';
}

export interface SieveEntrySnapshot {
  pageId: number;
  label: string;
  tag: WorkloadTag;
  visited: boolean;
  pteAccessed?: boolean;
  isHand: boolean;
  accessCount: number;
  justHit: boolean;
  justInserted: boolean;
}

export interface SieveSnapshot {
  kind: 'sieve';
  entries: SieveEntrySnapshot[]; // index 0 = head (newest), last = tail (oldest)
  handIndex: number; // -1 if null
}

export interface LfuEntrySnapshot {
  pageId: number;
  label: string;
  tag: WorkloadTag;
  freq: number;
  pteAccessed?: boolean;
  accessCount: number;
  justHit: boolean;
  justInserted: boolean;
}

export interface LfuSnapshot {
  kind: 'lfu';
  buckets: Array<{
    freq: number;
    entries: LfuEntrySnapshot[];
  }>;
  minFreq: number;
}

export interface LinearEntrySnapshot {
  pageId: number;
  label: string;
  tag: WorkloadTag;
  pteAccessed?: boolean;
  accessCount: number;
  justHit: boolean;
  justInserted: boolean;
}

export interface LinearSnapshot {
  kind: 'plain_lru' | 'mru';
  entries: LinearEntrySnapshot[]; // index 0 = MRU head, last = LRU tail
  evictEnd: 'tail' | 'head';
}

export type AlgoVisualSnapshot =
  | MglruSnapshot
  | ClruSnapshot
  | ArcSnapshot
  | SieveSnapshot
  | LfuSnapshot
  | LinearSnapshot;

/** Snapshot of a single physical DRAM page frame (`pfn = 0 .. capacity - 1`) in `LinuxMMModel`. */
export interface PhysicalFrameSnapshot {
  pfn: number;
  pageId: number;
  label: string;
  tag: WorkloadTag;
  lruType: LruPageType;
  channel: AccessChannel;
  pteYoung: boolean;
  accessCount: number;
  lastTouchStep: number;
  lastOutcome: StepOutcome;
  /** Label of the folio previously evicted from this PFN when allocated (if any) */
  replacedLabel?: string;
}

export interface AlgoRunnerState {
  id: AlgoId;
  metrics: AlgoMetrics;
  visual: AlgoVisualSnapshot;
  /** Fixed physical RAM frame layout indexed by `pfn` (`0 .. capacity - 1`); `null` = free frame */
  physicalFrames: Array<PhysicalFrameSnapshot | null>;
  lastEvent: SimEventLog | null;
}

export interface TelemetryPoint {
  step: number;
  phaseLabel?: string;
  hitRates: Record<AlgoId, number>;
  rollingHitRates: Record<AlgoId, number>;
  activeRatios: Record<AlgoId, number>;
  evictions: Record<AlgoId, number>;
  refaults: Record<AlgoId, number>;
  hotResident: Record<AlgoId, number>;
  lockRates: Record<AlgoId, number>;
  costPerOp: Record<AlgoId, number>;
  agingTick: boolean;
}

export interface CacheAlgorithm {
  readonly id: AlgoId;
  readonly capacity: number;
  access(req: PageAccessRequest): SimEventLog;
  triggerAging?(step: number, reason?: string): SimEventLog | null;
  getMetrics(): AlgoMetrics;
  getVisualSnapshot(): AlgoVisualSnapshot;
  getPhysicalFrames(): Array<PhysicalFrameSnapshot | null>;
  reset(capacity: number, options?: AlgoOptions): void;
}

export interface AlgoOptions {
  enableShadowRefault?: boolean;
  /** Linux vm.swappiness (1..200, default 60; higher drives more aggressive anon/shared aging) */
  swappiness?: number;
  agingInterval?: number;
}
