import { ALGO_META, ALL_ALGO_IDS } from '../engine/algorithms';
import type { SimulatorConfig } from '../engine/simulator';
import type { AlgoId } from '../engine/types';
import { WORKLOAD_LIST } from '../engine/workloads';

export interface CuratedScenario {
  id: string;
  title: string;
  badge: string;
  description: string;
  targetTab: 'arena' | 'anatomy' | 'telemetry';
  config: Partial<SimulatorConfig>;
  visibleAlgos: AlgoId[];
  warmupSteps: number;
}

export const CURATED_SCENARIOS: CuratedScenario[] = [
  {
    id: 'zipf_stall_default',
    title: '00 :: Zipf + LRU Stall (Mixed Default Benchmark)',
    badge: 'default mix',
    description:
      'Persistent Zipfian core (35%) mixed with a shifting Zipfian working set (65%) rotating every 16x RAM steps. Exposes LFU freeze, SIEVE shift lag, Linux 7.4 Mainline MGLRU PID/sticky-WS lag, and Plain LRU tail churn while MGLRU-FGRD & MGLRU-FG lead.',
    targetTab: 'arena',
    config: { workloadId: 'zipf_stall', capacity: 128, zipfTheta: 1.1, channelMode: 'fd', enableShadowRefault: true },
    visibleAlgos: ['mglru_fg_rd', 'mglru_fg', 'mglru_base', 'clru'],
    warmupSteps: 2560,
  },
  {
    id: 'ideal_cold_pollution',
    title: '01 :: Ideal Model — Cold Cache Pollution (1-Shot Scan Flood)',
    badge: 'ideal: cold poll',
    description:
      'Pure scan-resistance model: a live 45% RAM hot set (3× passes/cycle) is flooded every cycle by fresh 1.15× RAM one-shot sequential cold scans. Plain LRU drops sharply (~37% amber), while scan-resistant policies retain ~97% of the hot set.',
    targetTab: 'arena',
    config: { workloadId: 'cold_pollution', capacity: 128, channelMode: 'fd', enableShadowRefault: true },
    visibleAlgos: ['mglru_fg_rd', 'mglru_fg', 'clru', 'plain_lru'],
    warmupSteps: 1200,
  },
  {
    id: 'ideal_hot_pollution',
    title: '02 :: Ideal Model — Hot Cache Pollution (Dead-Hot Epoch Shift)',
    badge: 'ideal: hot poll',
    description:
      'Pure aging / history-pollution dual (zero cold noise): a 65% RAM hot set is hammered 10× then abandoned completely for a new 65% RAM set every epoch. Exposes Linux 7.4 Mainline MGLRU’s sticky PG_workingset (Tier 3) force-protection stall alongside LFU & SIEVE (<25% red), while MGLRU-FG & MGLRU-FGRD age dead epochs out cleanly.',
    targetTab: 'arena',
    config: { workloadId: 'hot_pollution', capacity: 128, channelMode: 'fd', enableShadowRefault: true },
    visibleAlgos: ['mglru_fg_rd', 'mglru_fg', 'mglru_base', 'lfu'],
    warmupSteps: 1400,
  },
  {
    id: 'akpm_repeating_scan',
    title: '03 :: Repeating 4× Scan — MGLRU-FG Gen-Wrap Bug vs MGLRU-FGRD',
    badge: 'RD fix: d > total',
    description:
      'Dedicated LKML repeating-scan reproducer: a 48% RAM hot set (2× passes/cycle) is flooded by 1.25× RAM bursts from a repeating 4× RAM cold file. Because max_seq stays stationary during cold scans, MGLRU-FG’s generation-only shadow check falsely promotes wrapping scan pages (degrading to ~37% amber, while Plain LRU stalls <25% red), whereas MGLRU-FGRD drops stale shadows (d = 4× RAM > total) and retains ~97% of the hot set.',
    targetTab: 'arena',
    config: { workloadId: 'repeating_scan', capacity: 128, channelMode: 'fd', enableShadowRefault: true },
    visibleAlgos: ['mglru_fg_rd', 'mglru_fg', 'mglru_base', 'plain_lru'],
    warmupSteps: 1600,
  },
  {
    id: 'fg_rd_cyclic',
    title: '04 :: MGLRU-FGRD — 2-Tier Cold-Tail Refault Distance (FD)',
    badge: '61e84896 + RD v2',
    description:
      'Over-capacity C+4 FD loop: MGLRU-FGRD activates inner cold-tail refaults (d < tail/2 || refs >= 2) WITHOUT the lru_gen_in_fault() gate, rescuing FD read() refaults to ~85% hit rate (vs ~55% PID-assisted MGLRU-FG and 0% for Linux 7.4 MGLRU, CLRU, ARC, SIEVE, LFU, and Plain LRU).',
    targetTab: 'arena',
    config: { workloadId: 'cyclic_loop', capacity: 128, channelMode: 'fd', enableShadowRefault: true },
    visibleAlgos: ['mglru_fg_rd', 'mglru_fg', 'clru', 'plain_lru'],
    warmupSteps: 1400,
  },
  {
    id: 'zipf_power',
    title: '05 :: Zipf Read — Proactive Climbing vs Linux 7.4 PID Lag',
    badge: 'zipf θ=1.15',
    description:
      'Hot FD pages climb all 4 generations proactively (expiring-gen promote + refs 7->3 overflow), cutting I/O ~12–18% vs Linux 7.4 Mainline MGLRU without waiting for refault feedback.',
    targetTab: 'arena',
    config: { workloadId: 'zipf_fio', capacity: 128, zipfTheta: 1.15, channelMode: 'fd', enableShadowRefault: true },
    visibleAlgos: ['mglru_fg_rd', 'mglru_fg', 'mglru_base', 'clru'],
    warmupSteps: 4000,
  },
  {
    id: 'stall_lru',
    title: '06 :: Stall-LRU Bug (64M -> 72M Working Set Shift)',
    badge: 'lore v7 + RD stall fix',
    description:
      'Phase 1 hammers Set A; Phase 2 shifts to Set B. LFU freezes on stale frequencies, Linux 7.4 MGLRU clings via sticky PG_workingset (~23%), while MGLRU-FG and MGLRU-FGRD (via stalled_refaults aging) break the stall and reach ~80–87%.',
    targetTab: 'telemetry',
    config: { workloadId: 'stall_lru_shift', capacity: 128, channelMode: 'auto', enableShadowRefault: true },
    visibleAlgos: ['mglru_fg_rd', 'mglru_fg', 'mglru_base', 'lfu'],
    warmupSteps: 1400,
  },
  {
    id: 'k8s_metrics',
    title: '07 :: Kernel Build (make -j48, sw=100) + K8s Active Metric',
    badge: 'commit b8cb1ef9',
    description:
      'Parallel cc1 anon heaps (PTE) + cc1/ld exec (mmap) + Zipfian headers & .c/.o streams (read()) under sw=100. MGLRU-FG & MGLRU-FGRD beat both Linux 7.4 MGLRU and CLRU while cutting lru_lock contention and keeping smooth Active workingset readings.',
    targetTab: 'telemetry',
    config: { workloadId: 'kernel_build', capacity: 128, swappiness: 100, channelMode: 'auto', enableShadowRefault: true },
    visibleAlgos: ['mglru_fg_rd', 'mglru_fg', 'mglru_base', 'clru'],
    warmupSteps: 1200,
  },
  {
    id: 'sqlite_grep',
    title: '08 :: SQLite Hot DB (readahead) vs Grep Small Cold Files',
    badge: 'cover letter [5]',
    description:
      'Reproduces the exact Linux 7.4 MGLRU regression: Baseline’s PG_referenced placement quirk puts cold sync grep files in min+1 ahead of hot sequential SQLite DB! MGLRU-FG & MGLRU-FGRD fix placement cleanly.',
    targetTab: 'arena',
    config: { workloadId: 'sqlite_grep', capacity: 128, channelMode: 'auto', enableShadowRefault: true },
    visibleAlgos: ['mglru_fg_rd', 'mglru_fg', 'mglru_base', 'clru'],
    warmupSteps: 800,
  },
  {
    id: 'aging_3d',
    title: '09 :: MGLRU Aging Sweeper & PTE Walk in 3D Ring',
    badge: 'mmap + read()',
    description:
      'Opens 3D Ring & Phase Space on a mixed mmap + FD trace. Hit [a] (STEP AGING) to watch sticky PTE A=1 beacons swept and O(1) ring rotation decay logical hotness.',
    targetTab: 'anatomy',
    config: { workloadId: 'mixed_mmap_fd', capacity: 128, channelMode: 'auto', enableShadowRefault: true },
    visibleAlgos: ['mglru_fg_rd', 'mglru_fg', 'mglru_base', 'clru'],
    warmupSteps: 500,
  },
  {
    id: 'photo_album_app',
    title: '10 :: Photo Album App (Grid Scroll -> Full-Res Swipe -> Album Switch)',
    badge: 'mobile/app mm',
    description:
      'Simulates browsing photo albums: app exec (mmap) + UI/bitmap heap (PTE anon) + per-album thumbnails (read()) hit by multi-page full-res photo streams & album switches. MGLRU-FG shields active state while aging out old albums.',
    targetTab: 'arena',
    config: { workloadId: 'photo_album', capacity: 128, swappiness: 100, channelMode: 'auto', enableShadowRefault: true },
    visibleAlgos: ['mglru_fg_rd', 'mglru_fg', 'mglru_base', 'clru'],
    warmupSteps: 960,
  },
];

interface MechanicsGuideViewProps {
  onLaunchScenario: (scenario: CuratedScenario) => void;
}

export function MechanicsGuideView({ onLaunchScenario }: MechanicsGuideViewProps) {
  return (
    <div className="flex flex-col gap-3">
      {/* One-Click Interactive Proofs */}
      <div className="k-panel">
        <div className="k-panel-bar flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 font-mono text-[11px]">
          <span className="font-bold text-[#e2e2dc]">
            <span className="text-[#4ade80]">[04]</span> INTERACTIVE KERNEL PROOFS
          </span>
          <span className="text-[10px] text-[#666d78]">
            Linux 7.4 base (f6d85065^) → MGLRU-FG (29d1ecb0) + FGRD (61e84896)
          </span>
        </div>

        <div className="grid grid-cols-1 gap-2.5 p-3 md:grid-cols-2 xl:grid-cols-3">
          {CURATED_SCENARIOS.map((sc) => (
            <button
              key={sc.id}
              type="button"
              onClick={() => onLaunchScenario(sc)}
              className="group flex flex-col justify-between border border-[#23272e] bg-[#0b0d0f] p-3 text-left transition-colors hover:border-[#4ade80]/60 hover:bg-[#111518]"
            >
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2 font-mono">
                  <span className="border border-[#4ade80]/40 bg-[#0d1810] px-1.5 py-0 text-[9.5px] text-[#4ade80]">
                    {sc.badge}
                  </span>
                  <span className="text-[10px] text-[#5e6570] group-hover:text-[#4ade80]">
                    [RUN -&gt;]
                  </span>
                </div>
                <h4 className="font-mono text-xs font-bold text-[#e2e2dc] group-hover:text-white">
                  {sc.title}
                </h4>
                <p className="font-prose mt-1.5 text-[11.5px] leading-relaxed text-[#9ca3af]">
                  {sc.description}
                </p>
              </div>
              <div className="mt-2.5 flex items-center justify-between border-t border-[#1a1e24] pt-1.5 font-mono text-[10px] text-[#666d78]">
                <span>
                  warmup={sc.warmupSteps} -&gt; {sc.targetTab}
                </span>
                <span className="text-[#4ade80]">-&gt;</span>
              </div>
            </button>
          ))}
        </div>
      </div>

      {/* Kernel Spec + Algorithm Reference */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <div className="k-panel">
          <div className="k-panel-bar px-3 py-1.5 font-mono text-[11px] font-bold text-[#4ade80]">
            // Documentation/mm/mglru-fg.txt :: PROMOTION &amp; AGING SPEC
          </div>
          <div className="space-y-2 p-3 font-mono text-[10.5px] text-[#c8cdd5]">
            <pre className="k-inset overflow-x-auto p-2.5 text-[10px] leading-relaxed text-[#b8bec8]">
{`Refs  Tier  Threshold / Rule (include/linux/mmzone.h)
----  ----  ------------------------------------------------
  0     0   cold / readahead (enters min_seq)
  1     0   LRU_REFS_REFERENCED  (used once; enters min_seq)
--- WORKINGSET FLOOR (workingset := refs >= 2) -------------
  2     1   LRU_REFS_WORKINGSET  (expiring gen -> gen+1)
  3     2   LRU_REFS_PROTECTED / ACTIVATED (active metric!)
  4     2   tier 2 (fls(refs - 1) = 2)
  5..6  3   tier 3 (MAX_NR_TIERS - 1)
  7     3   LRU_REFS_MAX (next hit -> gen+1, cap refs=3!)`}
            </pre>

            <div className="k-inset p-2.5 leading-relaxed text-[#9ca3af]">
              <div className="mb-1 font-bold text-[#38bdf8]">
                folio_inc_lru_refs() [lockless lruvec CAS :: 29d1ecb09844, mm/vmscan.c]
              </div>
              • <b>0 lru_lock on hits</b>: uses atomic <code>try_cmpxchg</code> on{' '}
              <code>folio-&gt;flags</code> (skips CAS when unchanged, <code>d2795e65b728</code>).
              <br />• FD hit with <code>refs &gt;= 2</code> in expiring gen (<code>min_seq</code>,{' '}
              <code>min+1</code>): lazy <code>flagGen = (gen+1)%4</code>, <code>refs &lt;= 3</code>.
              <br />• FD hit with <code>refs &gt; 7</code> in non-max gen: overflow promote{' '}
              <code>gen+1</code>, <code>refs = 3</code> (resolved in <code>sort_folio()</code>).
              <br />• Mapped PTE hit sets hardware <code>A=1</code>; Aging PTE walk promotes{' '}
              <code>refs &gt;= 2</code> (or <code>exec</code>) straight to <code>max_gen</code>.
              <br />• <code>inc_max_seq()</code> shifts every resident folio 1 generation older in{' '}
              <code>O(1)</code> with zero per-folio cache-line writes.
            </div>
            <div className="k-inset p-2.5 leading-relaxed text-[#9ca3af]">
              <div className="mb-1 font-bold text-[#bef264]">
                MGLRU-FGRD Refault Distance [61e848965d00 + 3 Kernel Reference Refinements]
              </div>
              • <b>Eviction-only clock + matched competing tail</b>: <code>lruvec-&gt;evictions</code>{' '}
              advances ONLY on eviction, and <code>lru_gen_tail_size()</code> sums{' '}
              <code>FILE + ANON</code> under the same <code>!file || swap_enabled</code> guard as{' '}
              <code>total</code> so mixed anon/file workloads compare apples-to-apples.
              <br />• <b>Two-tier cold-tail activation (no fault gate)</b>: inside{' '}
              <code>distance &lt; tail</code>, prior <code>refs</code> are restored; full{' '}
              <code>PG_active</code> jump requires <code>distance &lt; tail / 2 || refs &gt;= 2</code>{' '}
              (prevents outer-tail 1-ref pages from leapfrogging hotter pages while covering both FD{' '}
              <code>read()</code> and <code>mmap()</code> refaults).
              <br />• <b>Stalled-refault aging (<code>stalled_refaults[]</code>)</b>: blocked
              in-RAM refaults (<code>tail &lt;= d &lt;= total</code>) trigger{' '}
              <code>inc_max_seq()</code> once they exceed <code>nr_young</code> (young-gen count
              <code>max_seq</code> + <code>max_seq - 1</code>), breaking <code>64M -&gt; 72M</code>{' '}
              cold-tail contraction stalls while long scans (<code>d &gt; total</code>) remain
              dropped as stale.
            </div>
          </div>
        </div>

        <div className="k-panel">
          <div className="k-panel-bar px-3 py-1.5 font-mono text-[11px] font-bold text-[#e2e2dc]">
            // LinuxMMModel SANDBOX + PLUGGABLE LruPolicy ({ALL_ALGO_IDS.length} SUB-COMPONENTS)
          </div>
          <div className="space-y-1.5 p-3 font-mono text-[10px]">
            {ALL_ALGO_IDS.map((id) => {
              const meta = ALGO_META[id];
              return (
                <div
                  key={id}
                  className="k-inset flex flex-col gap-0.5 px-2.5 py-1.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <span className="font-bold" style={{ color: meta.color }}>
                        {meta.name}
                      </span>
                      <span
                        className={`border px-1 py-0 text-[8.5px] ${
                          meta.pteCollectMode === 'walk_mm + rmap'
                            ? 'border-[#4ade80]/40 bg-[#0d1810] text-[#4ade80]'
                            : 'border-[#f59e0b]/35 bg-[#16120a] text-[#f59e0b]'
                        }`}
                      >
                        {meta.pteCollectMode === 'walk_mm + rmap' ? 'PT:walk_mm' : 'PT:rmap'}
                      </span>
                      <span
                        className={`border px-1 py-0 text-[8.5px] ${
                          meta.shadowMode === 'XArray'
                            ? 'border-[#38bdf8]/35 bg-[#0a131a] text-[#38bdf8]'
                            : meta.shadowMode === 'B1/B2 ghost'
                              ? 'border-[#c084fc]/35 bg-[#16101f] text-[#c084fc]'
                              : 'border-[#262b33] bg-[#0a0c0e] text-[#636a74]'
                        }`}
                      >
                        SHD:
                        {meta.shadowMode === 'XArray'
                          ? 'XArray'
                          : meta.shadowMode === 'B1/B2 ghost'
                            ? 'B1/B2'
                            : 'off'}
                      </span>
                    </div>
                    <span className="text-[9.5px] text-[#666d78]">{meta.flagsCost}</span>
                  </div>
                  <div className="text-[#9ca3af]">{meta.evictionRule}</div>
                </div>
              );
            })}

            <div className="mt-2 border-l-2 border-[#f59e0b] bg-[#16120a] px-2.5 py-2 text-[10px] text-[#fde68a]/90">
              <b>SHARED LinuxMMModel SANDBOX (PAGE TABLE + RMAP + TRADE-OFFS):</b> Every policy runs
              inside its own isolated <code>LinuxMMModel</code> (RAM ∈ <code>{'{64, 128, 256}p'}</code>,
              fixed 4 KiB order-0 folios, 1-for-1 reclaim, fixed <code>MIN_LRU_BATCH = 16</code>)
              holding a simulated 2-level Page Table (<code>PMD=8 PTEs</code>), Page Cache XArray,
              and flat <code>6×</code> Shadow XArray (ignoring per-inode <code>xa_node</code>{' '}
              shrinker &amp; unlink drops). Only two hotness sources exist: VFS{' '}
              <code>folio_mark_accessed()</code> on <code>read()</code> (applied before LRU add for
              sync reads — no <code>folio_batch</code> window — and after LRU add for readahead) and
              hardware sticky <code>pte_young</code> bits in the Page Table. Under memory pressure,{' '}
              <code>CLRU</code> performs a <b>double rmap walk</b> (<code>shrink_active_list()</code>{' '}
              + <code>shrink_inactive_list()</code>), non-MGLRU policies probe{' '}
              <code>folio_referenced()</code> at eviction only, while <code>MGLRU-FG</code> /{' '}
              <code>MGLRU</code> combine forward <code>walk_mm()</code> sweeps with eviction-time{' '}
              <code>lru_gen_look_around()</code> (Bloom filters and <code>madvise()</code> /{' '}
              <code>MADV_*</code> VMA advice hints are intentionally omitted to keep the MM model
              focused on core reclaim mechanics).
            </div>
          </div>
        </div>
      </div>

      {/* Honest Workload Pattern & Realism Coverage Table */}
      <div className="k-panel">
        <div className="k-panel-bar flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 font-mono text-[11px]">
          <span className="font-bold text-[#e2e2dc]">
            <span className="text-[#38bdf8]">[TRACE SPEC]</span> WORKLOAD REALISM &amp; EXACT PATTERNS COVERED
          </span>
          <span className="text-[10px] text-[#f59e0b]">
            synthetic stochastic models (not raw blktrace/ftrace captures)
          </span>
        </div>
        <div className="divide-y divide-[#1a1e24] p-3 font-mono text-[10px]">
          {WORKLOAD_LIST.map((w) => (
            <div key={w.id} className="grid grid-cols-1 gap-1.5 py-2 first:pt-0 last:pb-0 md:grid-cols-12">
              <div className="md:col-span-3">
                <div className="font-bold text-[#e2e2dc]">{w.name}</div>
                <div className="mt-0.5 text-[9px] text-[#666d78]">
                  [{w.category}] · IO: <span className="text-[#94a3b8]">{w.ioModelLabel}</span>
                </div>
              </div>
              <div className="text-[#7dd3fc] md:col-span-5">{w.pattern}</div>
              <div className="font-prose text-[11px] text-[#9ca3af] md:col-span-4">{w.summary}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
