import { SeededRng, ZipfSampler } from './rng';
import type { AccessChannel, PageAccessRequest, WorkloadTag } from './types';

export type WorkloadId =
  | 'zipf_stall'
  | 'cold_pollution'
  | 'hot_pollution'
  | 'repeating_scan'
  | 'zipf_fio'
  | 'sqlite_grep'
  | 'ycsb_compaction'
  | 'kernel_build'
  | 'photo_album'
  | 'stall_lru_shift'
  | 'mixed_mmap_fd'
  | 'cyclic_loop';

export interface WorkloadConfig {
  id: WorkloadId;
  name: string;
  shortName: string;
  category: 'Ideal Model' | 'Real-World Model' | 'Kernel Benchmark' | 'Adversarial';
  /** Exact synthetic access pattern & simplifications covered by this workload */
  pattern: string;
  summary: string;
  whatToWatch: string;
  recommendedCapacity: number;
  defaultChannel: AccessChannel | 'mixed';
  /** Fixed kernel IO path description (shown read-only when supportsChannelSelect is false) */
  ioModelLabel: string;
  /** True only for workloads where changing read()/mmap makes experimental sense (e.g. fio) */
  supportsChannelSelect?: boolean;
  supportsZipfTheta?: boolean;
  supportsSwappiness?: boolean;
}

export const WORKLOAD_LIST: WorkloadConfig[] = [
  {
    id: 'zipf_stall',
    name: 'Zipf + LRU Stall (Mixed Shift)',
    shortName: 'Zipf + Stall',
    category: 'Kernel Benchmark',
    pattern: '35% persistent Zipf core (1.5× RAM) + 65% shifting Zipf set (2.5× RAM, rotates every 16× RAM)',
    summary:
      'Persistent Zipfian hot core (35%, 1.5× RAM) mixed with a shifting Zipfian working set (65%, 2.5× RAM) that rotates every 16× RAM steps — combining power-law frequency skew with periodic LRU-stall working-set shifts.',
    whatToWatch:
      'Exposes every weakness at once: LFU freezes on abandoned epochs, SIEVE lags on shifts, Mainline MGLRU traps FD pages & sticky PG_workingset, Plain LRU suffers cold-tail churn; MGLRU-FG & MGLRU-FGRD climb hot Zipf tiers and age stale epochs cleanly.',
    recommendedCapacity: 128,
    defaultChannel: 'fd',
    ioModelLabel: 'read() / mmap',
    supportsChannelSelect: true,
    supportsZipfTheta: true,
  },
  {
    id: 'cold_pollution',
    name: 'Ideal: Cold Cache Pollution (1-Shot Scan Flood)',
    shortName: 'Cold Pollution',
    category: 'Ideal Model',
    pattern: 'Live hot set (45% RAM, 3× passes/cycle) flooded by non-repeating 1-shot sequential cold scans (1.15× RAM/burst)',
    summary:
      'Canonical pure scan-resistance model: a steady hot working set (45% RAM, touched 3× per cycle) is repeatedly flooded by fresh 1.15× RAM one-shot sequential cold scans (zero shadow reuse).',
    whatToWatch:
      'Pure recency caches (Plain LRU) wipe the entire hot set on every scan burst (degrading to ~37% amber); all scan-resistant policies including MGLRU-FG, MGLRU-FGRD, and Linux 7.4 MGLRU retain ~97% of the hot set (~54%).',
    recommendedCapacity: 128,
    defaultChannel: 'fd',
    ioModelLabel: 'read() / mmap',
    supportsChannelSelect: true,
  },
  {
    id: 'hot_pollution',
    name: 'Ideal: Hot Cache Pollution (Dead-Hot Shift)',
    shortName: 'Hot Pollution',
    category: 'Ideal Model',
    pattern: 'Heavily hammered hot set (65% RAM, 10× passes) abandoned each epoch for a brand-new 65% RAM set (zero cold noise)',
    summary:
      'Canonical aging / history-pollution model (dual of cold pollution): each epoch heavily hammers a 65% RAM working set, then abandons it completely for a disjoint 65% RAM set (65% + 65% = 130% > RAM) with zero cold scan noise.',
    whatToWatch:
      'Linux 7.4 MGLRU locks hammered Epoch-1 pages into sticky PG_workingset (Tier 3) and force-protects them out of min_seq (<25% red stall), just like LFU & SIEVE; MGLRU-FG & MGLRU-FGRD drain min_seq via lazy promotion and age dead hot epochs out cleanly.',
    recommendedCapacity: 128,
    defaultChannel: 'fd',
    ioModelLabel: 'read() / mmap',
    supportsChannelSelect: true,
  },
  {
    id: 'repeating_scan',
    name: 'Repeating 4× Scan (FG Gen-Wrap Bug)',
    shortName: 'Repeating 4× Scan',
    category: 'Kernel Benchmark',
    pattern: 'Live hot set (48% RAM, 2× passes/cycle) flooded by repeating 4× RAM sequential cold scan (1.25× RAM bursts; distance = 4× RAM >> RAM)',
    summary:
      'Reproduces the LKML generation-only shadow bug (AKPM repeating-scan case): a 4× RAM cold file wraps continuously through min_seq without advancing max_seq, causing generation-only refault checks to misclassify stale scan shadows as recent.',
    whatToWatch:
      'MGLRU-FG’s abs(max_seq - evictedMinSeq) < 4 falsely promotes wrapping 4× cold scan pages over the hot set (dropping to ~37% amber while Plain LRU stalls <25% red); MGLRU-FGRD checks eviction distance (4× RAM > total), drops every stale shadow, and retains ~97% of the hot set.',
    recommendedCapacity: 128,
    defaultChannel: 'fd',
    ioModelLabel: 'read() / mmap',
    supportsChannelSelect: true,
  },
  {
    id: 'zipf_fio',
    name: 'Zipf Read (Skewed 4K)',
    shortName: 'Zipf Read',
    category: 'Kernel Benchmark',
    pattern: 'Stationary i.i.d. Zipf(θ) random 4K reads over 2.5× RAM keyspace',
    summary:
      'Power-law Zipf(θ) random 4K reads over a 2.5× RAM keyspace (with 25% warmup ramp, matching a 2.5× RAM working-set ratio).',
    whatToWatch:
      'MGLRU-FG & MGLRU-FGRD climb hot pages proactively up 4 gens; Mainline MGLRU traps FD pages in min_seq waiting on lagging 2:3 PID.',
    recommendedCapacity: 128,
    defaultChannel: 'fd',
    ioModelLabel: 'read() / mmap',
    supportsChannelSelect: true,
    supportsZipfTheta: true,
  },
  {
    id: 'sqlite_grep',
    name: 'SQLite Hot DB + Grep Small Files',
    shortName: 'SQLite + Grep',
    category: 'Real-World Model',
    pattern: 'Synthetic: 42% RAM sequential readahead DB bursts vs 1.15× RAM sync 1-page cold reads (readahead-vs-sync asymmetry)',
    summary:
      'Synthetic model of Kairui cover-letter [5]: SQLite sequentially scans a hot DB (readahead, refs=0 on insert) while grep reads tiny cold files (>10× RAM, sync read, refs=1). Simplifies away B-tree random I/O & WAL writes to isolate readahead placement.',
    whatToWatch:
      'Mainline MGLRU’s PG_referenced quirk puts cold grep files in min+1 ahead of hot readahead DB! MGLRU-FG & MGLRU-FGRD fix placement & climb DB hot pages.',
    recommendedCapacity: 128,
    defaultChannel: 'fd',
    ioModelLabel: 'db:ra-read() grep:sync-read()',
    supportsChannelSelect: false,
  },
  {
    id: 'kernel_build',
    name: 'Linux Kernel Build (make -j48)',
    shortName: 'Kernel Build',
    category: 'Real-World Model',
    pattern: 'Synthetic: 44% Zipf headers (read) + 8% exec (mmap) + 32% Zipf/epoch anon (PTE) + 16% 1-shot .c/.o (no fork/exit/writeback)',
    summary:
      'Stochastic multi-channel model of parallel builds: cc1 anon heaps (PTE) + cc1/ld exec (mmap) + Zipfian headers & one-shot .c/.o streams (read()). Omits process fork/exit bulk frees, dirty writeback throttling, and multi-page file contiguity.',
    whatToWatch:
      'Covers mixed Anon + File + Exec contention & swap balance: MGLRU-FG / MGLRU-FGRD separate reused headers & hot heaps across 4 gens + 3-bit refs while cutting rmap/lock overhead.',
    recommendedCapacity: 128,
    defaultChannel: 'mixed',
    ioModelLabel: 'anon:PT exec:mmap src/obj:read()',
    supportsChannelSelect: false,
    supportsSwappiness: true,
  },
  {
    id: 'ycsb_compaction',
    name: 'DB YCSB + SSTable Compaction',
    shortName: 'YCSB + Compact',
    category: 'Real-World Model',
    pattern: 'Synthetic: 4.5× RAM Zipf point reads (mmap idx + read KV) + periodic 1.25× RAM sequential scan bursts (no WAL/LSM levels)',
    summary:
      'Stochastic model of LSM-backed DB workloads (RocksDB/MongoDB): skewed Zipfian point queries (FD + mmap index) hit every 4× RAM steps by sequential SSTable compaction bursts. Omits write memtables, range scans, and userspace block cache.',
    whatToWatch:
      'Covers skewed working set + periodic cold compaction scan bursts: compare how MGLRU-FGRD / MGLRU-FG cut disk misses vs Mainline MGLRU, CLRU, and Plain LRU.',
    recommendedCapacity: 128,
    defaultChannel: 'mixed',
    ioModelLabel: 'idx:mmap kv/sst:read()',
    supportsChannelSelect: false,
    supportsZipfTheta: true,
  },
  {
    id: 'photo_album',
    name: 'Photo Album App (Gallery Scroll)',
    shortName: 'Photo Album',
    category: 'Real-World Model',
    pattern: 'Synthetic: persistent exec/UI anon + epoch-shifting Zipf thumbs + 4p sequential photo bursts + short swipe-back',
    summary:
      '3-state stochastic gallery model (Grid → Full-Res Swipe → Swipe-Back): persistent UI/codec exec (mmap) & UI anon (PTE) + per-album Zipfian thumbnails (read()) that shift on album switches, flooded by 4-page photo bursts. Omits GPU/DMA-BUF & LMKD.',
    whatToWatch:
      'Covers combined cold-burst + hot-shift + short-revisit patterns: full-res swipes thrash LRU, album switches pollute LFU & Mainline MGLRU, while MGLRU-FG / MGLRU-FGRD adapt cleanly.',
    recommendedCapacity: 128,
    defaultChannel: 'mixed',
    ioModelLabel: 'ui/bmp:PT app:mmap thumb/img:read()',
    supportsChannelSelect: false,
    supportsSwappiness: true,
  },
  {
    id: 'stall_lru_shift',
    name: 'Working Set Shift (Stall-LRU)',
    shortName: 'WS Shift 64→72M',
    category: 'Kernel Benchmark',
    pattern: 'Single shift: Phase 1 hammers 50% RAM Set A -> Phase 2 abandons A and loops over 56.25% RAM Set B (LKML 64M->72M)',
    summary:
      'Single-transition LKML v7 reproducer: Phase 1 hammers Set A (64M / 50% RAM) heavily; Phase 2 abandons Set A and loops over Set B (72M / 56.25% RAM in 128M memcg).',
    whatToWatch:
      'LFU freezes on stale Set A frequencies, Mainline MGLRU stalls on sticky PG_workingset, and SIEVE hand-locks; MGLRU-FG & MGLRU-FGRD (via stalled_refaults aging) recover cleanly.',
    recommendedCapacity: 128,
    defaultChannel: 'fd',
    ioModelLabel: 'file:read()',
    supportsChannelSelect: false,
  },
  {
    id: 'mixed_mmap_fd',
    name: 'Mapped (PTE Walk) + FD Mix',
    shortName: 'mmap + read()',
    category: 'Ideal Model',
    pattern: 'Uniform 26% RAM mmap hot + 28% RAM FD hot + 32% cold stream (channel-fairness & walk_mm balance test)',
    summary:
      'Synthetic channel-balance model combining mmap() pages (sticky hardware A-bit discovered during MGLRU aging walks), exec pages, buffered FD reads, and cold pollution.',
    whatToWatch:
      'Isolates PTE-walk vs FD promotion fairness: watch PTE A-bit LEDs accumulate and sweep on aging cycles without starving either channel.',
    recommendedCapacity: 128,
    defaultChannel: 'mixed',
    ioModelLabel: 'exec/hot:mmap file:read()',
    supportsChannelSelect: false,
  },
  {
    id: 'cyclic_loop',
    name: 'Cyclic Scan Loop (C + 4)',
    shortName: 'Cyclic C+4',
    category: 'Adversarial',
    pattern: 'Pure sequential loop over C + 4 pages (exceeds RAM by 4 pages; textbook LRU worst case)',
    summary:
      'Sequential loop over C + 4 pages — slightly larger than cache capacity. The textbook worst case for Plain LRU, CLRU, ARC, SIEVE, and Mainline MGLRU.',
    whatToWatch:
      'Plain LRU/CLRU/ARC/SIEVE/MGLRU collapse to 0.0% hits! MRU retains C-1 pages, while MGLRU-FGRD cold-tail refault activation rescues FD loops to ~88%.',
    recommendedCapacity: 128,
    defaultChannel: 'fd',
    ioModelLabel: 'read() / mmap',
    supportsChannelSelect: true,
  },
];

export function getWorkloadConfig(id: WorkloadId): WorkloadConfig {
  return WORKLOAD_LIST.find((w) => w.id === id) ?? WORKLOAD_LIST[0];
}

export interface WorkloadGeneratorOptions {
  workloadId: WorkloadId;
  capacity: number;
  zipfTheta?: number;
  channelMode?: 'auto' | 'fd' | 'mapped' | 'mixed';
  seed?: number;
}

function formatPageLabel(prefix: string, id: number): string {
  return `${prefix}${id.toString().padStart(2, '0')}`;
}

/**
 * Stateful streaming workload generator producing deterministic, kernel-faithful page access sequences.
 */
export class WorkloadStream {
  private readonly cfg: WorkloadGeneratorOptions;
  private readonly rng: SeededRng;
  private step = 0;

  // Per-workload internal state
  private zipf?: ZipfSampler;
  private stallCoreZipf?: ZipfSampler;
  private buildHeaderZipf?: ZipfSampler;
  private buildAnonZipf?: ZipfSampler;
  private albumThumbZipf?: ZipfSampler;
  private albumUiAnonZipf?: ZipfSampler;
  private albumMode: 'grid' | 'viewer' | 'swipe_back' = 'grid';
  private albumModeStepsLeft = 0;
  private albumPhotoSeq = 0;
  private albumPhotoPageOffset = 0;
  private albumRecentPhotoIds: number[] = [];
  private albumRevisitPhotoBase = 12000;
  private albumRevisitOffset = 0;
  private coldCursor = 1000;
  private coldPollHotRemaining = 0;
  private coldPollScanRemaining = 0;
  private coldPollHotCursor = 0;
  private coldPollScanCursor = 0;
  private repScanHotRemaining = 0;
  private repScanBurstRemaining = 0;
  private repScanHotCursor = 0;
  private repScanFileCursor = 0;
  private hotPollCursor = 0;
  private sqliteCursor = 0;
  private sqliteBurstRemaining = 0;
  private grepBurstRemaining = 0;
  private buildTuEpoch = 0;
  private cyclePos = 0;
  private subCursor = 0;
  private phaseBCursor = 0;
  private compactRemaining = 0;
  private compactCursor = 2000;
  private customQueue: PageAccessRequest[] = [];
  private readonly supportsChannelSelect: boolean;

  constructor(cfg: WorkloadGeneratorOptions) {
    this.cfg = {
      zipfTheta: 1.1,
      channelMode: 'auto',
      seed: 0x20261209,
      ...cfg,
    };
    this.rng = new SeededRng(this.cfg.seed);
    this.supportsChannelSelect = Boolean(getWorkloadConfig(this.cfg.workloadId).supportsChannelSelect);

    // Exact 40G / 16G = 2.5x RAM keyspace for `zipf_fio` (matching v9 cover letter FIO benchmark);
    // keep 4.5x RAM for `ycsb_compaction` (DB working set + SSTable churn).
    if (this.cfg.workloadId === 'zipf_stall') {
      const theta = this.cfg.zipfTheta ?? 1.1;
      this.stallCoreZipf = new ZipfSampler(
        Math.max(24, Math.round(this.cfg.capacity * 1.5)),
        Math.min(1.45, theta + 0.1)
      );
      this.zipf = new ZipfSampler(Math.max(48, Math.round(this.cfg.capacity * 2.5)), theta);
    } else if (this.cfg.workloadId === 'zipf_fio') {
      const keyspace = Math.max(48, Math.round(this.cfg.capacity * 2.5));
      this.zipf = new ZipfSampler(keyspace, this.cfg.zipfTheta ?? 1.1);
    } else if (this.cfg.workloadId === 'ycsb_compaction') {
      const keyspace = Math.max(48, Math.round(this.cfg.capacity * 4.5));
      this.zipf = new ZipfSampler(keyspace, this.cfg.zipfTheta ?? 1.1);
    } else if (this.cfg.workloadId === 'kernel_build') {
      // Skewed kernel include/*.h header popularity (core headers read 100s of times, subsystem headers ~5-15x, rare headers 1-2x)
      this.buildHeaderZipf = new ZipfSampler(Math.max(32, Math.round(this.cfg.capacity * 3.0)), 1.15);
      // Skewed parallel cc1 ANON heaps (hot compiler symbol/AST tables + lukewarm optimizer passes + cold allocations)
      this.buildAnonZipf = new ZipfSampler(Math.max(16, Math.round(this.cfg.capacity * 1.4)), 1.05);
    } else if (this.cfg.workloadId === 'photo_album') {
      // Skewed per-album thumbnail cache + SQLite album index (recent/visible grid rows revisited often)
      this.albumThumbZipf = new ZipfSampler(Math.max(16, Math.round(this.cfg.capacity * 1.4)), 1.2);
      // App UI / RecyclerView / Skia persistent anon heap
      this.albumUiAnonZipf = new ZipfSampler(Math.max(8, Math.round(this.cfg.capacity * 0.5)), 1.15);
    }
  }

  enqueueCustom(req: Omit<PageAccessRequest, 'step'>): void {
    this.customQueue.push({ ...req, step: 0 });
  }

  private resolveChannel(natural: AccessChannel): AccessChannel {
    if (!this.supportsChannelSelect) return natural;
    const mode = this.cfg.channelMode ?? 'auto';
    if (mode === 'fd') return 'fd';
    if (mode === 'mapped') return 'mapped';
    return natural;
  }

  next(): PageAccessRequest {
    const s = ++this.step;
    if (this.customQueue.length > 0) {
      const item = this.customQueue.shift()!;
      return { ...item, step: s };
    }

    const c = this.cfg.capacity;
    switch (this.cfg.workloadId) {
      case 'zipf_stall': {
        const theta = this.cfg.zipfTheta ?? 1.1;
        const epochSpan = Math.max(400, c * 16);
        const epoch = Math.floor((s - 1) / epochSpan);
        const inEpoch = (s - 1) % epochSpan;
        const phaseLabel =
          epoch === 0
            ? `Zipf θ=${theta.toFixed(2)} · Epoch #1 (Core + Set A)`
            : inEpoch < c * 4
              ? `Zipf θ=${theta.toFixed(2)} · WS Shift → Epoch #${epoch + 1} (Stall)`
              : `Zipf θ=${theta.toFixed(2)} · Epoch #${epoch + 1} (Steady)`;

        if (this.rng.next() < 0.35) {
          // Persistent Zipfian hot core (35% traffic, 1.5x RAM)
          const rank = this.stallCoreZipf!.sample(this.rng);
          const hotCutoff = Math.max(4, Math.floor(c * 0.35));
          const tag: WorkloadTag = rank < hotCutoff ? 'hot' : 'warm';
          const natural: AccessChannel =
            this.cfg.channelMode === 'mixed'
              ? rank % 3 === 0
                ? 'mapped'
                : 'fd'
              : 'fd';
          return {
            step: s,
            pageId: rank + 1,
            label: formatPageLabel(tag === 'hot' ? 'H' : 'W', rank + 1),
            channel: this.resolveChannel(natural),
            lruType: 'file',
            readahead: false,
            tag,
            phaseLabel,
          };
        } else {
          // Shifting Zipfian working set (65% traffic, 2.5x RAM per epoch; old epochs go cold!)
          const rank = this.zipf!.sample(this.rng);
          const wsCutoff = Math.max(6, Math.floor(c * 0.45));
          const isEven = epoch % 2 === 0;
          const tag: WorkloadTag =
            rank < wsCutoff ? (isEven ? 'phase_a' : 'phase_b') : 'cold';
          const prefix = tag === 'cold' ? 'C' : isEven ? 'A' : 'B';
          const natural: AccessChannel =
            this.cfg.channelMode === 'mixed'
              ? rank % 4 === 0
                ? 'mapped'
                : 'fd'
              : 'fd';
          return {
            step: s,
            pageId: 1000 + epoch * 1000 + rank + 1,
            label: formatPageLabel(prefix, (rank % 99) + 1),
            channel: this.resolveChannel(natural),
            lruType: 'file',
            readahead: false,
            tag,
            phaseLabel,
          };
        }
      }

      case 'cold_pollution': {
        // Ideal Model #1: Cold Cache Pollution (Pure 1-Shot Scan Flood)
        // A steady hot set H (45% RAM, touched 3x per cycle) is repeatedly flooded by fresh
        // non-repeating 1.15x RAM sequential cold scan bursts (zero shadow wrap).
        // Plain LRU collapses (<38% RED); all scan-resistant policies hold ~54% (~97% H retained).
        const hotSize = Math.max(4, Math.floor(c * 0.45));
        const burstSize = Math.max(c + 4, Math.round(c * 1.15));

        if (this.coldPollHotRemaining <= 0 && this.coldPollScanRemaining <= 0) {
          this.coldPollHotRemaining = hotSize * 3;
        }

        if (this.coldPollHotRemaining > 0) {
          this.coldPollHotRemaining--;
          if (this.coldPollHotRemaining === 0) {
            this.coldPollScanRemaining = burstSize;
          }
          const idx = this.coldPollHotCursor++ % hotSize;
          const id = idx + 1;
          const natural: AccessChannel =
            this.cfg.channelMode === 'mixed' ? (idx % 3 === 0 ? 'mapped' : 'fd') : 'fd';
          return {
            step: s,
            pageId: id,
            label: formatPageLabel('H', id),
            channel: this.resolveChannel(natural),
            lruType: 'file',
            readahead: false,
            tag: 'hot',
            phaseLabel: `Cold Pollution: Hot Set (${hotSize}p ×3)`,
          };
        } else {
          this.coldPollScanRemaining--;
          const idx = this.coldPollScanCursor++;
          const id = 2000 + idx;
          const natural: AccessChannel =
            this.cfg.channelMode === 'mixed' ? (idx % 4 === 0 ? 'mapped' : 'fd') : 'fd';
          return {
            step: s,
            pageId: id,
            label: `S${(idx % 99).toString().padStart(2, '0')}`,
            channel: this.resolveChannel(natural),
            lruType: 'file',
            readahead: true,
            tag: 'scan',
            phaseLabel: `Cold Pollution: 1-Shot Scan Burst (${burstSize}p)`,
          };
        }
      }

      case 'repeating_scan': {
        // Dedicated Kernel Benchmark: Repeating 4x RAM Cold Scan (AKPM Generation-Only Shadow Bug)
        // A steady hot set H (48% RAM, touched 2x per cycle) is flooded by 1.25x RAM sequential bursts
        // drawn from a repeating 4x RAM cold file (refault distance = 4C >> C).
        // Because cold pages stream continuously through min_seq without advancing max_seq, MGLRU-FG's
        // generation-only `abs(max_seq - evictedMinSeq) < 4` falsely treats wrapping scan shadows as
        // recent and promotes the cold scan over H (<40% RED!), while MGLRU-FGRD rejects `d > total`.
        const hotSize = Math.max(4, Math.floor(c * 0.48));
        const scanFileSize = Math.max(c * 4, 64);
        const burstSize = Math.max(c + 4, Math.round(c * 1.25));

        if (this.repScanHotRemaining <= 0 && this.repScanBurstRemaining <= 0) {
          this.repScanHotRemaining = hotSize * 2;
        }

        if (this.repScanHotRemaining > 0) {
          this.repScanHotRemaining--;
          if (this.repScanHotRemaining === 0) {
            this.repScanBurstRemaining = burstSize;
          }
          const idx = this.repScanHotCursor++ % hotSize;
          const id = idx + 1;
          const natural: AccessChannel =
            this.cfg.channelMode === 'mixed' ? (idx % 3 === 0 ? 'mapped' : 'fd') : 'fd';
          return {
            step: s,
            pageId: id,
            label: formatPageLabel('H', id),
            channel: this.resolveChannel(natural),
            lruType: 'file',
            readahead: false,
            tag: 'hot',
            phaseLabel: `Repeating 4× Scan: Hot Set (${hotSize}p ×2)`,
          };
        } else {
          this.repScanBurstRemaining--;
          const idx = this.repScanFileCursor++ % scanFileSize;
          const id = 2000 + idx;
          const natural: AccessChannel =
            this.cfg.channelMode === 'mixed' ? (idx % 4 === 0 ? 'mapped' : 'fd') : 'fd';
          return {
            step: s,
            pageId: id,
            label: `S${(idx % 99).toString().padStart(2, '0')}`,
            channel: this.resolveChannel(natural),
            lruType: 'file',
            readahead: true,
            tag: 'scan',
            phaseLabel: `Repeating 4× Scan: Wrap Burst (${burstSize}p of ${scanFileSize}p)`,
          };
        }
      }

      case 'hot_pollution': {
        // Ideal Model #2: Hot Cache Pollution (Dead-Hot Working-Set Aging)
        // Pure dual of Cold Pollution: ZERO cold scan noise!
        // Each epoch heavily hammers a 65% RAM working set for 10 full passes (accumulating huge
        // frequency / active / sticky workingset state), then abandons it completely for a disjoint
        // 65% RAM working set (65% + 65% = 130% > RAM).
        // Optimal hit rate ~= 9/10 = 90.0%; frequency-hoarding/sticky-hot policies collapse <40% RED!
        const setSize = Math.max(6, Math.round(c * 0.65));
        const epochSteps = setSize * 10;
        const epoch = Math.floor((s - 1) / epochSteps);
        const idx = this.hotPollCursor++ % setSize;
        const isEven = epoch % 2 === 0;
        const id = 1 + epoch * (setSize + 16) + idx;
        const natural: AccessChannel =
          this.cfg.channelMode === 'mixed' ? (idx % 3 === 0 ? 'mapped' : 'fd') : 'fd';
        return {
          step: s,
          pageId: id,
          label: `${isEven ? 'A' : 'B'}${(idx + 1).toString().padStart(2, '0')}`,
          channel: this.resolveChannel(natural),
          lruType: 'file',
          // Sequential pass over each epoch's file triggers Linux VFS readahead
          readahead: true,
          tag: isEven ? 'phase_a' : 'phase_b',
          phaseLabel: `Hot Pollution: Epoch #${epoch + 1} (${setSize}p dead-hot shift)`,
        };
      }

      case 'zipf_fio': {
        const rank = this.zipf!.sample(this.rng);
        const hotCutoff = Math.max(4, Math.floor(c * 0.45));
        const warmCutoff = Math.max(hotCutoff + 6, Math.floor(c * 1.4));
        const tag: WorkloadTag =
          rank < hotCutoff ? 'hot' : rank < warmCutoff ? 'warm' : 'cold';
        const natural: AccessChannel =
          this.cfg.channelMode === 'mixed'
            ? rank % 3 === 0
              ? 'mapped'
              : 'fd'
            : 'fd';
        return {
          step: s,
          pageId: rank + 1,
          label: formatPageLabel(tag === 'hot' ? 'H' : tag === 'warm' ? 'W' : 'C', rank + 1),
          channel: this.resolveChannel(natural),
          lruType: 'file',
          // Random 4K fio reads: no sequential readahead -> sync folio_batch path
          readahead: false,
          tag,
          phaseLabel: `Zipf θ=${(this.cfg.zipfTheta ?? 1.1).toFixed(2)}`,
        };
      }

      case 'sqlite_grep': {
        // Exact Kairui cover-letter [5] reproducer:
        // SQLite continuously scans a hot DB range (sequential readahead -> enters LRU with refs=0!),
        // while grep iterates over many small cold files (sync 1-page read -> PG_referenced=1 before drain!).
        const hotSetSize = Math.max(5, Math.floor(c * 0.42));
        if (this.sqliteBurstRemaining <= 0 && this.grepBurstRemaining <= 0) {
          this.sqliteBurstRemaining = hotSetSize * 2;
        }
        if (this.sqliteBurstRemaining > 0) {
          this.sqliteBurstRemaining--;
          if (this.sqliteBurstRemaining === 0) {
            this.grepBurstRemaining = Math.max(14, Math.round(c * 1.15));
          }
          // Sequential scan over the hot SQLite DB range (triggers readahead)
          const idx = (this.sqliteCursor++) % hotSetSize;
          const id = idx + 1;
          return {
            step: s,
            pageId: id,
            label: formatPageLabel('DB', id),
            channel: this.resolveChannel('fd'),
            lruType: 'file',
            readahead: true,
            tag: 'hot',
            phaseLabel: 'SQLite Hot DB Scan (readahead)',
          };
        } else {
          this.grepBurstRemaining--;
          // Many tiny cold files: sync read (no readahead -> PG_referenced=1 before batch drain!)
          const coldRange = c * 32;
          const coldId = 100 + ((this.coldCursor++) % coldRange);
          return {
            step: s,
            pageId: coldId,
            label: `G${((coldId - 100) % 99).toString().padStart(2, '0')}`,
            channel: this.resolveChannel('fd'),
            lruType: 'file',
            readahead: false,
            tag: 'scan',
            phaseLabel: 'Grep Small Cold Files (sync)',
          };
        }
      }

      case 'kernel_build': {
        // Authentic `make -j48 defconfig` in a constrained 2G–3G memcg with swap:
        // Fixed mixed IO channels matching real Linux kernel builds:
        //   - ANON (parallel cc1 heaps/AST/RTL/dying TUs): ALWAYS PTE-based ('mapped', lruType='anon')
        //   - Exec binaries (cc1, as, ld): ALWAYS mmap ('mapped', lruType='file', tag='exec')
        //   - Headers (include/linux/*.h, drivers/*/*.h): ALWAYS read() with skewed Zipfian reuse
        //   - Source/object streams (.c, .d, .o): ALWAYS one-shot sync read()
        const execCount = Math.max(2, Math.floor(c * 0.12));
        const hotHeaderCut = Math.max(4, Math.floor(c * 0.30));
        const warmHeaderCut = Math.max(hotHeaderCut + 6, Math.floor(c * 0.95));
        const hotAnonCut = Math.max(3, Math.floor(c * 0.22));
        const tuTransientSize = Math.max(4, Math.floor(c * 0.25));

        const tuEpoch = Math.floor(s / Math.max(40, Math.round(c * 2.8)));
        if (tuEpoch !== this.buildTuEpoch) {
          this.buildTuEpoch = tuEpoch;
        }
        const r = this.rng.next();

        if (r < 0.44) {
          // Shared kernel headers (include/linux/*.h & subsystem *.h) — Zipfian FD read()
          const rank = this.buildHeaderZipf!.sample(this.rng);
          const tag: WorkloadTag =
            rank < hotHeaderCut ? 'hot' : rank < warmHeaderCut ? 'warm' : 'cold';
          return {
            step: s,
            pageId: 1 + rank,
            label: `${tag === 'hot' ? 'H' : tag === 'warm' ? 'S' : 'h'}${(rank + 1)
              .toString()
              .padStart(2, '0')}`,
            channel: 'fd',
            lruType: 'file',
            readahead: true,
            tag,
            phaseLabel: `make -j [TU #${tuEpoch + 1}]`,
          };
        } else if (r < 0.52) {
          // Compiler & linker executable text (cc1 / as / ld) — ALWAYS mmap exec
          const id = 500 + this.rng.int(execCount);
          return {
            step: s,
            pageId: id,
            label: `X${(id - 499).toString().padStart(2, '0')}`,
            channel: 'mapped',
            lruType: 'file',
            tag: 'exec',
            phaseLabel: `make -j [TU #${tuEpoch + 1}]`,
          };
        } else if (r < 0.84) {
          // Parallel cc1 ANON memory — ALWAYS PTE-based ('mapped', lruType='anon')
          // Mix of Zipfian long-lived compiler structures + rotating per-TU transient heaps
          if (this.rng.next() < 0.62) {
            const rank = this.buildAnonZipf!.sample(this.rng);
            const isHotAnon = rank < hotAnonCut;
            return {
              step: s,
              pageId: 600 + rank,
              label: `${isHotAnon ? 'A' : 'a'}${(rank + 1).toString().padStart(2, '0')}`,
              channel: 'mapped',
              lruType: 'anon',
              tag: isHotAnon ? 'hot' : 'warm',
              phaseLabel: `make -j [TU #${tuEpoch + 1}]`,
            };
          } else {
            const id = 800 + (tuEpoch % 10) * tuTransientSize + this.rng.int(tuTransientSize);
            return {
              step: s,
              pageId: id,
              label: `T${((id - 800) % 99).toString().padStart(2, '0')}`,
              channel: 'mapped',
              lruType: 'anon',
              tag: 'warm',
              phaseLabel: `make -j [TU #${tuEpoch + 1}]`,
            };
          }
        } else {
          // Cold one-shot .c / .d / .o source & object files — ALWAYS sync read()
          const id = 1200 + ((this.coldCursor++) % (c * 28));
          return {
            step: s,
            pageId: id,
            label: `O${((id - 1200) % 99).toString().padStart(2, '0')}`,
            channel: 'fd',
            lruType: 'file',
            readahead: false,
            tag: 'cold',
            phaseLabel: `make -j [TU #${tuEpoch + 1}]`,
          };
        }
      }

      case 'photo_album': {
        // Realistic mobile/desktop photo album app browsing session across multiple albums:
        // Fixed mixed IO model:
        //   - App UI & image codec binaries (libskia, libjpeg, app.odex): ALWAYS mmap exec
        //   - App persistent UI heap & transient decoded RGBA bitmap ring buffers: ALWAYS PTE-based anon
        //   - Per-album thumbnail cache & SQLite metadata: ALWAYS read() (shifts when switching albums!)
        //   - Full-resolution JPEG/HEIC photo stream: ALWAYS sequential readahead read() (multi-page bursts)
        const execCount = Math.max(2, Math.floor(c * 0.1));
        const hotThumbCut = Math.max(4, Math.floor(c * 0.28));
        const warmThumbCut = Math.max(hotThumbCut + 4, Math.floor(c * 0.75));
        const hotAnonCut = Math.max(3, Math.floor(c * 0.2));
        const photoPages = 4; // 4 pages per high-res photo burst
        const bitmapPoolSlots = Math.max(2, Math.floor(c * 0.14));

        // User switches to a different photo album periodically (old album thumbnails go cold!)
        const albumSpanSteps = Math.max(180, c * 6);
        const albumIdx = Math.floor((s - 1) / albumSpanSteps);
        const albumTag = `A${(albumIdx % 6) + 1}`;
        const albumThumbStride = Math.max(32, Math.round(c * 2.0));
        const albumThumbBase = 1000 + (albumIdx % 6) * albumThumbStride;

        // Transition between realistic user browsing modes within the current album
        if (this.albumModeStepsLeft <= 0) {
          if (this.albumMode === 'grid') {
            this.albumMode = 'viewer';
            this.albumModeStepsLeft = Math.max(20, Math.round(c * 1.25));
            this.albumPhotoPageOffset = 0;
          } else if (this.albumMode === 'viewer') {
            if (this.albumRecentPhotoIds.length >= 2 && this.rng.next() < 0.45) {
              this.albumMode = 'swipe_back';
              this.albumModeStepsLeft = photoPages + 4;
              // Revisit the photo 1 or 2 swipes back (compare shots / pinch-zoom)
              const backIdx = Math.max(
                0,
                this.albumRecentPhotoIds.length - (this.rng.next() < 0.65 ? 2 : 3)
              );
              this.albumRevisitPhotoBase = this.albumRecentPhotoIds[backIdx];
              this.albumRevisitOffset = 0;
            } else {
              this.albumMode = 'grid';
              this.albumModeStepsLeft = Math.max(20, Math.round(c * 1.15));
            }
          } else {
            this.albumMode = 'grid';
            this.albumModeStepsLeft = Math.max(20, Math.round(c * 1.15));
          }
        }
        this.albumModeStepsLeft--;

        const phaseLabel =
          this.albumMode === 'grid'
            ? `Album #${albumIdx + 1}: Grid Scroll`
            : this.albumMode === 'viewer'
              ? `Album #${albumIdx + 1}: Full-Res Swipe`
              : `Album #${albumIdx + 1}: Swipe Back / Zoom`;

        const r = this.rng.next();

        // 1. App binary / image codec exec (mmap, persistent across album switches)
        if (r < 0.09) {
          const id = 5000 + this.rng.int(execCount);
          return {
            step: s,
            pageId: id,
            label: `X${(id - 4999).toString().padStart(2, '0')}`,
            channel: 'mapped',
            lruType: 'file',
            tag: 'exec',
            phaseLabel,
          };
        }

        // 2. App persistent UI thread / RecyclerView / compositor anon heap (PTE)
        if (r < 0.25) {
          const rank = this.albumUiAnonZipf!.sample(this.rng);
          const isHot = rank < hotAnonCut;
          return {
            step: s,
            pageId: 6000 + rank,
            label: `U${(rank + 1).toString().padStart(2, '0')}`,
            channel: 'mapped',
            lruType: 'anon',
            tag: isHot ? 'hot' : 'warm',
            phaseLabel,
          };
        }

        // Helper for current album thumbnails + shared global SQLite album index
        const sampleAlbumThumb = (readahead: boolean): PageAccessRequest => {
          if (this.rng.next() < 0.18) {
            // Global SQLite album directory / Favorites metadata (persistent across albums)
            const metaCount = Math.max(2, Math.floor(c * 0.1));
            const id = 1 + this.rng.int(metaCount);
            return {
              step: s,
              pageId: id,
              label: `M${id.toString().padStart(2, '0')}`,
              channel: 'fd',
              lruType: 'file',
              readahead: false,
              tag: 'hot',
              phaseLabel,
            };
          }
          const rank = this.albumThumbZipf!.sample(this.rng);
          const tag: WorkloadTag =
            rank < hotThumbCut ? 'hot' : rank < warmThumbCut ? 'warm' : 'cold';
          return {
            step: s,
            pageId: albumThumbBase + rank,
            label: `${albumTag}${((rank % 99) + 1).toString().padStart(2, '0')}`,
            channel: 'fd',
            lruType: 'file',
            readahead,
            tag,
            phaseLabel,
          };
        };

        if (this.albumMode === 'grid') {
          // Grid browsing: active album's Zipfian thumbnails + occasional unseen strip sync read
          if (r < 0.85) {
            return sampleAlbumThumb(true);
          } else {
            const id = 24000 + ((this.coldCursor++) % (c * 24));
            return {
              step: s,
              pageId: id,
              label: `N${((id - 24000) % 99).toString().padStart(2, '0')}`,
              channel: 'fd',
              lruType: 'file',
              readahead: false,
              tag: 'cold',
              phaseLabel,
            };
          }
        }

        if (this.albumMode === 'swipe_back') {
          // Swipe back to a recent photo (zoom / favorite / metadata check)
          if (this.albumRevisitOffset < photoPages) {
            const id = this.albumRevisitPhotoBase + this.albumRevisitOffset++;
            return {
              step: s,
              pageId: id,
              label: `P${((id - 12000) % 99).toString().padStart(2, '0')}`,
              channel: 'fd',
              lruType: 'file',
              readahead: true,
              tag: 'warm',
              phaseLabel,
            };
          } else {
            return sampleAlbumThumb(false);
          }
        }

        // Full-res Viewer Mode: forward swipe streams 4-page high-res photos (readahead scan!)
        // + allocates transient decoded RGBA bitmap anon buffers (rotated per photo epoch).
        if (r < 0.37) {
          const bmpEpoch = Math.floor(this.albumPhotoSeq / 3);
          const id = 8000 + (bmpEpoch % 12) * bitmapPoolSlots + this.rng.int(bitmapPoolSlots);
          return {
            step: s,
            pageId: id,
            label: `B${((id - 8000) % 99).toString().padStart(2, '0')}`,
            channel: 'mapped',
            lruType: 'anon',
            tag: 'warm',
            phaseLabel,
          };
        }

        if (r < 0.50) {
          // Bottom filmstrip / EXIF lookup touches current album thumbnails & metadata
          return sampleAlbumThumb(true);
        }

        // Sequential multi-page full-resolution JPEG/HEIC file read (stream scan!)
        const photoLibrarySlots = Math.max(40, c * 8);
        const photoBase = 12000 + (this.albumPhotoSeq % photoLibrarySlots) * photoPages;
        const pageId = photoBase + this.albumPhotoPageOffset;
        this.albumPhotoPageOffset++;
        if (this.albumPhotoPageOffset >= photoPages) {
          this.albumPhotoPageOffset = 0;
          this.albumRecentPhotoIds.push(photoBase);
          if (this.albumRecentPhotoIds.length > 6) this.albumRecentPhotoIds.shift();
          this.albumPhotoSeq++;
        }
        return {
          step: s,
          pageId,
          label: `P${((pageId - 12000) % 99).toString().padStart(2, '0')}`,
          channel: 'fd',
          lruType: 'file',
          readahead: true,
          tag: 'scan',
          phaseLabel,
        };
      }

      case 'ycsb_compaction': {
        const compactPeriod = Math.max(120, Math.round(c * 4));
        if (this.compactRemaining <= 0 && s > c * 2 && s % compactPeriod === 0) {
          this.compactRemaining = Math.max(12, Math.round(c * 1.25));
        }

        if (this.compactRemaining > 0 && this.rng.next() < 0.72) {
          this.compactRemaining--;
          const id = 400 + ((this.compactCursor++) % (c * 14));
          return {
            step: s,
            pageId: id,
            label: `K${((id - 400) % 99).toString().padStart(2, '0')}`,
            channel: this.resolveChannel('fd'),
            lruType: 'file',
            readahead: true,
            tag: 'scan',
            phaseLabel: 'SSTable Compaction Burst',
          };
        }

        const rank = this.zipf!.sample(this.rng);
        const hotCutoff = Math.max(4, Math.floor(c * 0.45));
        const isMappedIdx = rank < Math.max(2, Math.floor(c * 0.2)) && rank % 2 === 0;
        const tag: WorkloadTag =
          rank < hotCutoff ? 'hot' : rank < c * 1.3 ? 'warm' : 'cold';
        return {
          step: s,
          pageId: rank + 1,
          label: formatPageLabel(isMappedIdx ? 'IX' : tag === 'hot' ? 'KV' : 'DK', rank + 1),
          channel: this.resolveChannel(isMappedIdx ? 'mapped' : 'fd'),
          lruType: 'file',
          readahead: false,
          tag,
          phaseLabel: 'YCSB Zipf Queries',
        };
      }

      case 'stall_lru_shift': {
        // Exact 64 MiB -> 72 MiB working-set shift inside a 128 MiB memcg (50% -> 56.25% RAM)
        const setASize = Math.max(4, Math.floor(c * 0.5));
        const setBSize = Math.max(setASize + 2, Math.round(c * 0.5625));
        const shiftStep = Math.max(140, c * 7);

        if (s <= shiftStep) {
          if (this.rng.next() < 0.85) {
            const idx = (this.subCursor++) % setASize;
            const id = idx + 1;
            return {
              step: s,
              pageId: id,
              label: `A${id.toString().padStart(2, '0')}`,
              channel: this.resolveChannel('fd'),
              lruType: 'file',
              readahead: true,
              tag: 'phase_a',
              phaseLabel: 'Phase 1: Hammer Set A (64M)',
            };
          } else {
            const coldId = 300 + ((this.coldCursor++) % (c * 8));
            return {
              step: s,
              pageId: coldId,
              label: `C${((coldId - 300) % 99).toString().padStart(2, '0')}`,
              channel: this.resolveChannel('fd'),
              lruType: 'file',
              readahead: false,
              tag: 'cold',
              phaseLabel: 'Phase 1: Hammer Set A (64M)',
            };
          }
        } else {
          const idx = (this.phaseBCursor++) % setBSize;
          const id = 100 + idx + 1;
          return {
            step: s,
            pageId: id,
            label: `B${(idx + 1).toString().padStart(2, '0')}`,
            channel: this.resolveChannel('fd'),
            lruType: 'file',
            readahead: true,
            tag: 'phase_b',
            phaseLabel: 'Phase 2: Shifted to Set B (72M)',
          };
        }
      }

      case 'mixed_mmap_fd': {
        const mmapHot = Math.max(3, Math.floor(c * 0.26));
        const fdHot = Math.max(3, Math.floor(c * 0.28));
        const r = this.rng.next();
        if (r < 0.34) {
          const id = 1 + this.rng.int(mmapHot);
          return {
            step: s,
            pageId: id,
            label: `M${id.toString().padStart(2, '0')}`,
            channel: this.resolveChannel('mapped'),
            lruType: 'file',
            tag: id <= 2 ? 'exec' : 'hot',
            phaseLabel: 'Mapped PTE + FD Mix',
          };
        } else if (r < 0.68) {
          const id = 40 + this.rng.int(fdHot);
          return {
            step: s,
            pageId: id,
            label: `F${(id - 39).toString().padStart(2, '0')}`,
            channel: this.resolveChannel('fd'),
            lruType: 'file',
            readahead: true,
            tag: 'hot',
            phaseLabel: 'Mapped PTE + FD Mix',
          };
        } else {
          const id = 200 + ((this.coldCursor++) % (c * 12));
          return {
            step: s,
            pageId: id,
            label: `C${((id - 200) % 99).toString().padStart(2, '0')}`,
            channel: this.resolveChannel(r < 0.78 ? 'mapped' : 'fd'),
            lruType: 'file',
            readahead: false,
            tag: 'cold',
            phaseLabel: 'Mapped PTE + FD Mix',
          };
        }
      }

      case 'cyclic_loop': {
        const loopSize = c + 4;
        const id = (this.cyclePos % loopSize) + 1;
        this.cyclePos++;
        const natural: AccessChannel =
          this.cfg.channelMode === 'mixed' ? (id % 3 === 0 ? 'mapped' : 'fd') : 'fd';
        return {
          step: s,
          pageId: id,
          label: `L${id.toString().padStart(2, '0')}`,
          channel: this.resolveChannel(natural),
          lruType: 'file',
          readahead: true,
          tag: 'warm',
          phaseLabel: `Loop ${loopSize} pages (C=${c})`,
        };
      }
    }
  }
}

export function parseCustomSequence(
  raw: string,
  defaultChannel: AccessChannel = 'fd'
): Array<Omit<PageAccessRequest, 'step'>> {
  const tokens = raw
    .trim()
    .split(/[\s,;]+/)
    .filter(Boolean);
  const idMap = new Map<string, number>();
  let nextId = 800;

  return tokens.map((tok) => {
    let label = tok.toUpperCase();
    let channel: AccessChannel = defaultChannel;
    let lruType: 'file' | 'anon' = 'file';
    if (label.endsWith(':PT') || label.endsWith(':MMAP')) {
      channel = 'mapped';
      label = label.replace(/:(PT|MMAP)$/, '');
    } else if (label.endsWith(':ANON')) {
      channel = 'mapped';
      lruType = 'anon';
      label = label.replace(/:ANON$/, '');
    } else if (label.endsWith(':FD')) {
      channel = 'fd';
      label = label.replace(/:FD$/, '');
    }

    let pageId = idMap.get(label);
    if (pageId === undefined) {
      const numeric = parseInt(label.replace(/^[A-Z]+/, ''), 10);
      if (!Number.isNaN(numeric) && /^[0-9]+$/.test(label)) {
        pageId = numeric;
        label = `P${numeric.toString().padStart(2, '0')}`;
      } else {
        pageId = nextId++;
      }
      idMap.set(label, pageId);
    }

    return {
      pageId,
      label: label.slice(0, 4),
      channel,
      lruType,
      readahead: false,
      tag: 'hot',
      phaseLabel: 'Custom Sequence',
    };
  });
}
