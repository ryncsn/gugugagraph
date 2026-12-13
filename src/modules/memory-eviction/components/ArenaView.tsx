import { ALGO_META, ALL_ALGO_IDS } from '../engine/algorithms';
import type { SimulatorSnapshot } from '../engine/simulator';
import type { AlgoId, MglruFolioSnapshot } from '../engine/types';
import { AlgoCard } from './AlgoCard';
import { PhysicalRamMap } from './PhysicalRamMap';

const COMPARE_PRESETS: Array<{ label: string; algos: AlgoId[] }> = [
  { label: 'MGLRU-FGRD+MGLRU-FG', algos: ['mglru_fg_rd', 'mglru_fg'] },
  { label: 'MGLRU-FG+MGLRU', algos: ['mglru_fg', 'mglru_base'] },
  { label: 'kernel', algos: ['mglru_fg_rd', 'mglru_fg', 'mglru_base', 'clru'] },
  { label: 'all 9', algos: ALL_ALGO_IDS },
];

interface ArenaViewProps {
  snapshot: SimulatorSnapshot;
  focusedAlgo: AlgoId;
  compareMode: boolean;
  compareAlgos: AlgoId[];
  selectedFolio: {
    folio: MglruFolioSnapshot;
    algoId: 'mglru_fg_rd' | 'mglru_fg' | 'mglru_base';
  } | null;
  onSelectFocusedAlgo: (id: AlgoId) => void;
  onToggleCompareMode: () => void;
  onChangeCompareAlgos: (algos: AlgoId[]) => void;
  onSelectFolio: (
    folio: MglruFolioSnapshot,
    algoId: 'mglru_fg_rd' | 'mglru_fg' | 'mglru_base'
  ) => void;
  onOpenAnatomy: () => void;
}

export function ArenaView({
  snapshot,
  focusedAlgo,
  compareMode,
  compareAlgos,
  selectedFolio,
  onSelectFocusedAlgo,
  onToggleCompareMode,
  onChangeCompareAlgos,
  onSelectFolio,
  onOpenAnatomy,
}: ArenaViewProps) {
  // Stable sort by live Hit Rate descending (tie-break by ALL_ALGO_IDS order to avoid jitter)
  const ranked = [...ALL_ALGO_IDS].sort((a, b) => {
    const diff = snapshot.algos[b].metrics.hitRate - snapshot.algos[a].metrics.hitRate;
    if (Math.abs(diff) > 1e-6) return diff;
    return ALL_ALGO_IDS.indexOf(a) - ALL_ALGO_IDS.indexOf(b);
  });

  const plainLruRate = snapshot.algos.plain_lru.metrics.hitRate;
  const minCostScore = Math.max(
    1,
    Math.min(...ALL_ALGO_IDS.map((id) => snapshot.algos[id].metrics.costScore))
  );

  const toggleCompareAlgo = (id: AlgoId) => {
    if (compareAlgos.includes(id)) {
      if (compareAlgos.length > 1) {
        onChangeCompareAlgos(compareAlgos.filter((a) => a !== id));
      }
    } else {
      onChangeCompareAlgos([...compareAlgos, id]);
    }
  };

  const handleRowClick = (id: AlgoId) => {
    if (compareMode) {
      toggleCompareAlgo(id);
    } else {
      onSelectFocusedAlgo(id);
    }
  };

  const displayedAlgos = compareMode ? compareAlgos : [focusedAlgo];
  const traceAlgoId = compareMode
    ? compareAlgos.includes('mglru_fg_rd')
      ? 'mglru_fg_rd'
      : compareAlgos.includes('mglru_fg')
        ? 'mglru_fg'
        : compareAlgos[0]
    : focusedAlgo;
  const traceEvents = snapshot.recentEventsByAlgo[traceAlgoId] ?? snapshot.recentEvents;

  const gridColsClass =
    displayedAlgos.length === 1
      ? 'grid-cols-1'
      : displayedAlgos.length <= 4
        ? 'grid-cols-1 xl:grid-cols-2'
        : 'grid-cols-1 xl:grid-cols-2 2xl:grid-cols-3';

  return (
    <div className="flex flex-col gap-3">
      {/* Full-Width Horizontal Physical RAM Frame Map (live PFN layout + workload access flink) */}
      <PhysicalRamMap
        step={snapshot.step}
        algos={snapshot.algos}
        displayedAlgos={displayedAlgos}
        compareMode={compareMode}
        selectedFolioId={selectedFolio?.folio.pageId ?? null}
        onSelectFolio={onSelectFolio}
      />

      <div className="flex flex-col gap-3 lg:flex-row lg:items-start">
      {/* LEFT (~20–22%): Vertical Ranked Algorithm Tabs sorted live by Hit Rate */}
      <aside className="k-panel w-full shrink-0 lg:sticky lg:top-[52px] lg:w-[270px] xl:w-[295px]">
        {/* Sidebar Header + Independent Compare Mode Switch */}
        <div className="k-panel-bar flex items-center justify-between gap-2 px-2.5 py-2 font-mono text-[10.5px]">
          <div className="flex items-center gap-1.5">
            <span className="font-bold text-[#4ade80]">[RANK]</span>
            <span className="font-semibold uppercase text-[#dcdcd6]">HIT RATE</span>
          </div>

          <button
            type="button"
            onClick={onToggleCompareMode}
            title="Toggle side-by-side multi-algorithm comparison (key: c)"
            className={`flex items-center gap-1.5 border px-2 py-0.5 text-[10px] font-semibold transition-colors ${
              compareMode
                ? 'border-[#f59e0b] bg-[#f59e0b]/18 text-[#fbbf24]'
                : 'border-[#2b3038] bg-[#0a0c0e] text-[#9ca3af] hover:border-[#4ade80]/60 hover:text-[#e2e2dc]'
            }`}
          >
            <span>COMPARE:{compareMode ? 'ON' : 'OFF'}</span>
            <span className="k-kbd">c</span>
          </button>
        </div>

        {/* Preset Strip — only shown when Compare Mode is enabled */}
        {compareMode && (
          <div className="flex flex-wrap items-center gap-1 border-b border-[#1d2127] bg-[#0b0d0f] px-2.5 py-1.5 font-mono text-[9.5px]">
            <span className="mr-0.5 text-[#5e6570]">SET:</span>
            {COMPARE_PRESETS.map((p) => {
              const isMatch =
                p.algos.length === compareAlgos.length &&
                p.algos.every((a) => compareAlgos.includes(a));
              return (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => onChangeCompareAlgos(p.algos)}
                  className={`border px-1.5 py-0.5 transition-colors ${
                    isMatch
                      ? 'border-[#f59e0b]/65 bg-[#f59e0b]/15 font-semibold text-[#fbbf24]'
                      : 'border-[#23272e] bg-[#090a0c] text-[#7a818c] hover:text-[#dcdcd6]'
                  }`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>
        )}

        {/* Vertical Ranked Tabs */}
        <div className="divide-y divide-[#1a1e24]">
          {ranked.map((id, rank) => {
            const meta = ALGO_META[id];
            const m = snapshot.algos[id].metrics;
            const pct = m.hitRate * 100;
            const isSelected = compareMode
              ? compareAlgos.includes(id)
              : focusedAlgo === id;

            return (
              <button
                key={id}
                type="button"
                onClick={() => handleRowClick(id)}
                className={`group relative flex w-full flex-col gap-1 px-3 py-2 text-left font-mono transition-colors ${
                  isSelected
                    ? 'bg-[#15191f] text-[#e2e2dc]'
                    : 'bg-[#0b0d0f] text-[#8c929b] hover:bg-[#101318] hover:text-[#d4d4cc]'
                }`}
              >
                {/* Left active rail */}
                {isSelected && (
                  <span
                    className="absolute inset-y-0 left-0 w-[3px]"
                    style={{ backgroundColor: meta.color }}
                  />
                )}

                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="w-4 shrink-0 text-[10px] text-[#5a616c] tabular-nums">
                      #{rank + 1}
                    </span>
                    <span
                      className="truncate font-bold"
                      style={{ color: isSelected ? meta.color : undefined }}
                    >
                      {meta.name}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5 tabular-nums">
                    <span
                      className="text-xs font-bold"
                      style={{ color: isSelected ? meta.color : '#c8cdd5' }}
                    >
                      {pct.toFixed(1)}%
                    </span>
                    {compareMode ? (
                      <span
                        className={`text-[10px] ${
                          isSelected ? 'text-[#f59e0b]' : 'text-[#444a54]'
                        }`}
                      >
                        {isSelected ? '[x]' : '[ ]'}
                      </span>
                    ) : (
                      <span
                        className={`text-[10px] ${
                          isSelected
                            ? 'text-[#4ade80]'
                            : 'text-transparent group-hover:text-[#5e6570]'
                        }`}
                      >
                        ▸
                      </span>
                    )}
                  </div>
                </div>

                {/* Progress bar + compact IO/Active telemetry */}
                <div className="flex items-center gap-2">
                  <div className="h-1 flex-1 bg-[#1b1f25]">
                    <div
                      className="h-full transition-all duration-150"
                      style={{
                        width: `${pct}%`,
                        backgroundColor: meta.color,
                        opacity: isSelected ? 1 : 0.6,
                      }}
                    />
                  </div>
                  <span
                    className="shrink-0 text-[9px] text-[#666d78] tabular-nums"
                    title={`misses=${m.misses} | est.IOPS=${m.effectiveIops} | cost=${m.costScore} (${m.costPerOp.toFixed(1)}/op)`}
                  >
                    io:{m.misses} iops:{m.effectiveIops}{' '}
                    <span
                      className={
                        m.costScore <= minCostScore * 1.25
                          ? 'text-[#4ade80]/85'
                          : m.costScore <= minCostScore * 2.2
                            ? 'text-[#f59e0b]/85'
                            : 'text-[#ef4444]/85'
                      }
                    >
                      cost:{m.costScore}
                    </span>
                  </span>
                </div>
              </button>
            );
          })}
        </div>

        {/* Live MGLRU-FGRD / MGLRU-FG vs MGLRU / CLRU IO & IOPS Delta Summary */}
        {(() => {
          const rdM = snapshot.algos.mglru_fg_rd.metrics;
          const fgM = snapshot.algos.mglru_fg.metrics;
          const baseM = snapshot.algos.mglru_base.metrics;
          const clruM = snapshot.algos.clru.metrics;
          if (fgM.evictions === 0 || baseM.misses === 0 || clruM.misses === 0) return null;
          const rdIoVsBase = ((rdM.misses / baseM.misses) - 1) * 100;
          const rdIopsVsBase =
            baseM.effectiveIops > 0 ? ((rdM.effectiveIops / baseM.effectiveIops) - 1) * 100 : 0;
          const ioVsBase = ((fgM.misses / baseM.misses) - 1) * 100;
          const iopsVsBase =
            baseM.effectiveIops > 0 ? ((fgM.effectiveIops / baseM.effectiveIops) - 1) * 100 : 0;
          const rdIoVsClru = ((rdM.misses / clruM.misses) - 1) * 100;
          const rdIopsVsClru =
            clruM.effectiveIops > 0 ? ((rdM.effectiveIops / clruM.effectiveIops) - 1) * 100 : 0;
          const fmt = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;
          return (
            <div className="border-t border-[#1d2127] bg-[#0a0c0e] px-2.5 py-1.5 font-mono text-[9.5px] tabular-nums text-[#7a818c]">
              <div className="flex items-center justify-between gap-1">
                <span>MGLRU-FGRD vs MGLRU</span>
                <span className={rdIoVsBase <= 0 ? 'font-semibold text-[#bef264]' : 'text-[#ef4444]'}>
                  {fmt(rdIoVsBase)} IO ({fmt(rdIopsVsBase)})
                </span>
              </div>
              <div className="mt-0.5 flex items-center justify-between gap-1">
                <span>MGLRU-FG vs MGLRU</span>
                <span className={ioVsBase <= 0 ? 'font-semibold text-[#4ade80]' : 'text-[#ef4444]'}>
                  {fmt(ioVsBase)} IO ({fmt(iopsVsBase)})
                </span>
              </div>
              <div className="mt-0.5 flex items-center justify-between gap-1">
                <span>MGLRU-FGRD vs CLRU</span>
                <span className={rdIoVsClru <= 0 ? 'font-semibold text-[#38bdf8]' : 'text-[#f59e0b]'}>
                  {fmt(rdIoVsClru)} IO ({fmt(rdIopsVsClru)})
                </span>
              </div>
            </div>
          );
        })()}

        {/* Sidebar Footer Hint */}
        <div className="border-t border-[#1d2127] bg-[#08090a] px-2.5 py-1.5 font-mono text-[9.5px] text-[#5e6570]">
          {compareMode
            ? `comparing ${compareAlgos.length} policies // click rows to toggle`
            : 'single focus // press [c] or COMPARE to diff'}
        </div>
      </aside>

      {/* RIGHT (~78–80%): Focused Internal Visualizer (or Multi-Algo Comparison when Compare is ON) */}
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        {/* Selected Folio Quick Inspection Strip */}
        {selectedFolio && (
          <div className="flex flex-wrap items-center justify-between gap-2 border border-[#4ade80]/50 bg-[#0d1610] px-3 py-1.5 font-mono text-[11px]">
            <div className="flex flex-wrap items-center gap-3 tabular-nums">
              <span className="font-bold text-[#4ade80]">
                INSPECT folio={selectedFolio.folio.label}
              </span>
              <span className="text-[#9ca3af]">
                algo={ALGO_META[selectedFolio.algoId].shortName}
              </span>
              <span className="text-[#dcdcd6]">
                gen={selectedFolio.folio.flagGen}
                {selectedFolio.folio.lazyPromoted
                  ? ` (lazy list_gen=${selectedFolio.folio.listGen})`
                  : ''}
              </span>
              <span className="text-[#f59e0b]">
                refs={selectedFolio.folio.refs} (T{selectedFolio.folio.tier})
              </span>
              <span className="text-[#8c929b]">
                {selectedFolio.folio.activeMetric ? 'ACTIVE' : 'INACTIVE'}
              </span>
            </div>
            <button
              type="button"
              onClick={onOpenAnatomy}
              className="border border-[#4ade80]/60 bg-[#4ade80]/15 px-2.5 py-0.5 text-[10px] font-semibold text-[#4ade80] hover:bg-[#4ade80]/25"
            >
              DECODE flags &amp; 3D RING -&gt;
            </button>
          </div>
        )}

        {/* Active Algorithm Detail Stage */}
        <div className={`grid gap-3 ${gridColsClass}`}>
          {displayedAlgos.map((id) => (
            <AlgoCard
              key={id}
              state={snapshot.algos[id]}
              baselineHitRate={plainLruRate}
              compact={displayedAlgos.length > 4}
              selectedFolioId={selectedFolio?.folio.pageId ?? null}
              onSelectFolio={onSelectFolio}
            />
          ))}
        </div>

        {/* Bottom Dock: Compact Legend + Live ftrace Pipe for Active Policy */}
        <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
          <div className="k-panel p-2.5 font-mono text-[10px] xl:col-span-4">
            <div className="mb-1.5 border-b border-[#1d2127] pb-1 font-semibold uppercase tracking-wide text-[#8c929b]">
              // FOLIO TIER &amp; FLAG KEY
            </div>
            <div className="grid grid-cols-2 gap-1.5 text-[10px]">
              <div className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 border border-[#38bdf8]/60 bg-[#0d1821]" />
                <span className="text-[#b8bec8]">T0 refs 0..1</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 border border-[#f59e0b]/70 bg-[#1f170b]" />
                <span className="text-[#b8bec8]">T1 refs 2 (WS)</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 border border-[#f97316]/80 bg-[#26140a]" />
                <span className="text-[#b8bec8]">T2 refs 3..4 (ACT)</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 border border-[#ef4444]/80 bg-[#290f11]" />
                <span className="text-[#b8bec8]">T3 refs 5..7</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="border border-dashed border-[#4ade80] px-1 text-[8px] text-[#4ade80]">
                  ^g
                </span>
                <span className="text-[#b8bec8]">lazy promote</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="h-2 w-2 bg-[#4ade80]" />
                <span className="text-[#b8bec8]">PTE A=1</span>
              </div>
            </div>
          </div>

          <div className="k-panel flex flex-col xl:col-span-8">
            <div className="k-panel-bar flex items-center justify-between px-2.5 py-1 font-mono text-[10px]">
              <span className="font-semibold" style={{ color: ALGO_META[traceAlgoId].color }}>
                /sys/kernel/tracing/trace_pipe :: {traceAlgoId}
              </span>
              <span className="text-[#5e6570]">newest first</span>
            </div>
            <div className="max-h-[124px] overflow-y-auto bg-[#08090a] px-2.5 py-1.5 font-mono text-[10px] tabular-nums">
              {traceEvents.length === 0 ? (
                <div className="text-[#525862]">
                  # tracer: {traceAlgoId} — press [SPACE] or [.] to stream trace...
                </div>
              ) : (
                traceEvents.slice(0, 14).map((ev, i) => (
                  <div
                    key={`${ev.step}-${i}`}
                    className="flex items-center gap-2 border-b border-[#13161b] py-0.5 last:border-b-0"
                  >
                    <span className="w-14 shrink-0 text-[#5a616c]">
                      [{ev.step.toString().padStart(5, '0')}]
                    </span>
                    <span
                      className={`w-16 shrink-0 font-bold ${
                        ev.aged
                          ? 'text-[#4ade80]'
                          : ev.outcome === 'hit_overflow_promote'
                            ? 'text-[#ef4444]'
                            : ev.outcome === 'hit_promote'
                              ? 'text-[#f59e0b]'
                              : ev.outcome === 'miss' || ev.outcome === 'refault'
                                ? 'text-[#f87171]'
                                : 'text-[#38bdf8]'
                      }`}
                    >
                      {ev.aged
                        ? 'AGING'
                        : ev.outcome === 'hit_overflow_promote'
                          ? 'OVERFLOW'
                          : ev.outcome === 'hit_promote'
                            ? 'PROMOTE'
                            : ev.outcome === 'hit_pte_mark'
                              ? 'PTE_A=1'
                              : ev.outcome.toUpperCase()}
                    </span>
                    <span className="truncate text-[#c8cdd5]">{ev.detail}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
