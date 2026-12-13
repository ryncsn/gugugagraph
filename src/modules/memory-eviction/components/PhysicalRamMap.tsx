import { useState } from 'react';
import { ALGO_META } from '../engine/algorithms';
import type {
  AlgoId,
  AlgoRunnerState,
  MglruFolioSnapshot,
  PhysicalFrameSnapshot,
  StepOutcome,
} from '../engine/types';

interface PhysicalRamMapProps {
  step: number;
  algos: Record<AlgoId, AlgoRunnerState>;
  displayedAlgos: AlgoId[];
  compareMode: boolean;
  selectedFolioId?: number | null;
  onSelectFolio?: (
    folio: MglruFolioSnapshot,
    algoId: 'mglru_fg_rd' | 'mglru_fg' | 'mglru_base'
  ) => void;
}

function fmtHexPfn(pfn: number, cap: number): string {
  const digits = cap > 256 ? 3 : 2;
  return `0x${pfn.toString(16).toUpperCase().padStart(digits, '0')}`;
}

function restingFrameFill(frame: PhysicalFrameSnapshot | null): string {
  if (!frame) return '#090b0e';
  // Heat factor in [0..1] based on log2(accessCount) so frequently hit frames stand out subtly
  const heat = Math.min(1, Math.log2(frame.accessCount + 1) / 4.2);

  if (frame.lruType === 'anon') {
    // Violet-indigo band for anonymous heap/stack frames
    const alpha = 0.24 + heat * 0.42;
    return `rgba(168, 85, 247, ${alpha.toFixed(2)})`;
  }
  if (frame.tag === 'exec') {
    const alpha = 0.28 + heat * 0.44;
    return `rgba(45, 212, 191, ${alpha.toFixed(2)})`;
  }
  if (frame.tag === 'hot' || frame.tag === 'phase_a' || frame.tag === 'phase_b') {
    const alpha = 0.22 + heat * 0.44;
    return `rgba(34, 197, 94, ${alpha.toFixed(2)})`;
  }
  if (frame.tag === 'warm') {
    const alpha = 0.18 + heat * 0.36;
    return `rgba(56, 189, 248, ${alpha.toFixed(2)})`;
  }
  // cold / scan pages: low-key cool slate
  const alpha = 0.2 + heat * 0.22;
  return `rgba(100, 116, 139, ${alpha.toFixed(2)})`;
}

function outcomeColor(outcome: StepOutcome): string {
  switch (outcome) {
    case 'hit':
      return '#4ade80';
    case 'hit_promote':
    case 'hit_overflow_promote':
      return '#f59e0b';
    case 'hit_pte_mark':
      return '#38bdf8';
    case 'refault':
      return '#fb923c';
    case 'miss':
      return '#ef4444';
  }
}

function outcomeFlinkClass(outcome: StepOutcome): string {
  switch (outcome) {
    case 'hit':
      return 'ram-flink-hit';
    case 'hit_promote':
    case 'hit_overflow_promote':
      return 'ram-flink-promote';
    case 'hit_pte_mark':
      return 'ram-flink-pte';
    case 'refault':
      return 'ram-flink-refault';
    case 'miss':
      return 'ram-flink-miss';
  }
}

function outcomeShortLabel(outcome: StepOutcome): string {
  switch (outcome) {
    case 'hit':
      return 'HIT';
    case 'hit_promote':
      return 'PROMO';
    case 'hit_overflow_promote':
      return 'OVFL_PROMO';
    case 'hit_pte_mark':
      return 'PTE_A=1';
    case 'refault':
      return 'REFAULT';
    case 'miss':
      return 'ALLOC/EVICT';
  }
}

export function PhysicalRamMap({
  step,
  algos,
  displayedAlgos,
  compareMode,
  selectedFolioId,
  onSelectFolio,
}: PhysicalRamMapProps) {
  const [hovered, setHovered] = useState<{
    algoId: AlgoId;
    pfn: number;
    frame: PhysicalFrameSnapshot | null;
  } | null>(null);

  // In single-focus mode show the active policy; in compare mode stack up to 4 policies PFN-aligned
  const shownIds = compareMode ? displayedAlgos.slice(0, 4) : [displayedAlgos[0] ?? 'mglru_fg_rd'];
  const primaryId = shownIds[0];
  const primaryState = algos[primaryId];
  const capacity = primaryState.physicalFrames.length;
  const isStacked = shownIds.length > 1;

  // Compute hex address ruler ticks (aligned cleanly to PFN grid)
  const tickStep = capacity <= 32 ? 4 : capacity <= 64 ? 8 : capacity <= 128 ? 16 : 32;
  const rulerTicks: number[] = [];
  for (let pfn = 0; pfn < capacity; pfn += tickStep) {
    rulerTicks.push(pfn);
  }

  // Live bus readout: hovered frame if any, otherwise the frame touched on the latest step of primaryId
  const activeBusFrame = (() => {
    if (hovered) return hovered;
    const frames = primaryState.physicalFrames;
    let latest: PhysicalFrameSnapshot | null = null;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      if (f && (!latest || f.lastTouchStep > latest.lastTouchStep)) {
        latest = f;
      }
    }
    return latest ? { algoId: primaryId, pfn: latest.pfn, frame: latest } : null;
  })();

  const handleClickFrame = (algoId: AlgoId, frame: PhysicalFrameSnapshot | null) => {
    if (!frame || !onSelectFolio) return;
    const visual = algos[algoId].visual;
    if (
      visual.kind !== 'mglru_fg_rd' &&
      visual.kind !== 'mglru_fg' &&
      visual.kind !== 'mglru_base'
    ) {
      return;
    }
    const found = visual.generations
      .flatMap((g) => g.folios)
      .find((f) => f.pageId === frame.pageId);
    if (found) {
      onSelectFolio(found, visual.kind);
    }
  };

  return (
    <section className="k-panel overflow-hidden">
      {/* Top Instrument Bar */}
      <div className="k-panel-bar flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 font-mono text-[10px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-bold text-[#4ade80]">[DRAM]</span>
          <span className="font-bold uppercase tracking-wide text-[#e2e2dc]">
            PHYSICAL RAM LAYOUT
          </span>
          <span className="text-[#666d78] tabular-nums">
            PFN {fmtHexPfn(0, capacity)}..{fmtHexPfn(Math.max(0, capacity - 1), capacity)} (
            {capacity} frames)
          </span>
          {!isStacked && (
            <span
              className="border border-[#262b33] bg-[#0a0c0e] px-1.5 py-0 font-semibold"
              style={{ color: ALGO_META[primaryId].color }}
            >
              {ALGO_META[primaryId].name}
            </span>
          )}
          {compareMode && displayedAlgos.length > 4 && (
            <span className="text-[9px] text-[#666d78]">
              (showing first 4 of {displayedAlgos.length})
            </span>
          )}
        </div>

        {/* Compact Flink & Frame Legend */}
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[9.5px] text-[#8c929b]">
          <span className="inline-flex items-center gap-1" title="Flink on cache hit">
            <span className="inline-block h-2 w-2 bg-[#4ade80]" />
            HIT
          </span>
          <span className="inline-flex items-center gap-1" title="Flink on lazy/active promotion">
            <span className="inline-block h-2 w-2 bg-[#f59e0b]" />
            PROMO
          </span>
          <span className="inline-flex items-center gap-1" title="Flink on hardware mapped PTE A=1 hit">
            <span className="inline-block h-2 w-2 bg-[#38bdf8]" />
            PTE
          </span>
          <span className="inline-flex items-center gap-1" title="Flink on shadow refault">
            <span className="inline-block h-2 w-2 bg-[#fb923c]" />
            REFLT
          </span>
          <span className="inline-flex items-center gap-1" title="Flink on cold miss / PFN eviction + alloc">
            <span className="inline-block h-2 w-2 bg-[#ef4444]" />
            EVICT/ALLOC
          </span>
          <span className="text-[#272c34]">│</span>
          <span className="inline-flex items-center gap-1" title="Anonymous memory frames carry violet bottom rail">
            <span className="inline-block h-1.5 w-2.5 border-b-2 border-[#c084fc] bg-[#3b2259]" />
            ANON
          </span>
          <span className="inline-flex items-center gap-1" title="Executable mmap pages">
            <span className="inline-block h-2 w-2 bg-[#2dd4bf]/70" />
            EXEC
          </span>
        </div>
      </div>

      {/* Physical Frame Strip(s) */}
      <div className="flex flex-col gap-1.5 bg-[#0a0c0e] px-3 py-2">
        {/* Hex PFN Address Ruler */}
        <div className={`flex items-center gap-2 ${isStacked ? '' : ''}`}>
          {isStacked && (
            <span className="w-[84px] shrink-0 font-mono text-[8.5px] uppercase text-[#565c66]">
              POLICY
            </span>
          )}
          <div className="relative h-3 flex-1 font-mono text-[8.5px] text-[#5e6570] tabular-nums">
            {rulerTicks.map((pfn) => (
              <span
                key={pfn}
                className="absolute top-0 border-l border-[#252a32] pl-1 leading-none"
                style={{ left: `${(pfn / Math.max(1, capacity)) * 100}%` }}
              >
                {fmtHexPfn(pfn, capacity)}
              </span>
            ))}
            <span className="absolute right-0 top-0 leading-none text-[#494f59]">
              {fmtHexPfn(Math.max(0, capacity - 1), capacity)}
            </span>
          </div>
          {isStacked && (
            <span className="w-[46px] shrink-0 text-right font-mono text-[8.5px] uppercase text-[#565c66]">
              HIT%
            </span>
          )}
        </div>

        {/* One horizontal PFN bank per shown policy */}
        {shownIds.map((algoId) => {
          const st = algos[algoId];
          const meta = ALGO_META[algoId];
          const frames = st.physicalFrames;
          const showMicroLabel = !isStacked && capacity <= 32;
          const isMglru =
            st.visual.kind === 'mglru_fg_rd' ||
            st.visual.kind === 'mglru_fg' ||
            st.visual.kind === 'mglru_base';

          return (
            <div key={algoId} className="flex items-center gap-2">
              {isStacked && (
                <div
                  className="w-[84px] shrink-0 truncate font-mono text-[10px] font-bold"
                  style={{ color: meta.color }}
                  title={meta.name}
                >
                  {meta.shortName}
                </div>
              )}

              <div
                className={`grid flex-1 border border-[#1d2229] bg-[#060708] p-[2px] ${
                  capacity <= 64 ? 'gap-[2px]' : 'gap-[1px]'
                }`}
                style={{
                  gridTemplateColumns: `repeat(${capacity}, minmax(0, 1fr))`,
                }}
                onMouseLeave={() => setHovered(null)}
              >
                {frames.map((frame, pfn) => {
                  const delta = frame && step > 0 ? step - frame.lastTouchStep : 9999;
                  const isActiveNow = delta === 0;
                  const isRecentTrail = delta > 0 && delta <= 5;
                  const isSelected =
                    frame !== null && selectedFolioId !== null && frame.pageId === selectedFolioId;
                  const isHovered = hovered?.algoId === algoId && hovered.pfn === pfn;
                  const trailAlpha = isRecentTrail ? (6 - delta) * 0.13 : 0;

                  return (
                    <div
                      key={pfn}
                      onMouseEnter={() => setHovered({ algoId, pfn, frame })}
                      onClick={() => handleClickFrame(algoId, frame)}
                      className={`relative select-none overflow-hidden transition-colors duration-100 ${
                        isStacked ? 'h-[18px]' : 'h-[30px]'
                      } ${isMglru && frame ? 'cursor-pointer' : 'cursor-crosshair'} ${
                        isSelected
                          ? 'z-10 ring-1 ring-[#ffffff]'
                          : isHovered
                            ? 'z-10 ring-1 ring-[#e2e2dc]/80'
                            : ''
                      }`}
                      style={{
                        backgroundColor: restingFrameFill(frame),
                      }}
                    >
                      {/* Hardware PTE A=1 top-edge indicator */}
                      {frame?.pteYoung && (
                        <span className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-[#4ade80]" />
                      )}

                      {/* ANON bottom rail for immediate FILE vs ANON layout visibility */}
                      {frame?.lruType === 'anon' && (
                        <span className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-[#c084fc]" />
                      )}

                      {/* Subtle 16-frame physical bank boundary tick */}
                      {pfn > 0 && pfn % tickStep === 0 && (
                        <span className="pointer-events-none absolute inset-y-0 left-0 w-[1px] bg-white/10" />
                      )}

                      {/* Phosphor afterglow trail for recently touched frames (steps -1..-5) */}
                      {frame && isRecentTrail && (
                        <span
                          className="pointer-events-none absolute inset-0"
                          style={{
                            backgroundColor: outcomeColor(frame.lastOutcome),
                            opacity: trailAlpha,
                          }}
                        />
                      )}

                      {/* Crisp live flink flash on active step access (keyed by lastTouchStep so consecutive hits re-flink!) */}
                      {frame && isActiveNow && (
                        <span
                          key={frame.lastTouchStep}
                          className={`pointer-events-none absolute inset-0 ${outcomeFlinkClass(
                            frame.lastOutcome
                          )}`}
                        />
                      )}

                      {/* Optional crisp micro-label when RAM <= 32p */}
                      {showMicroLabel && frame && (
                        <span className="pointer-events-none relative z-[1] flex h-full items-center justify-center font-mono text-[8px] font-semibold leading-none text-[#e2e2dc]/90">
                          {frame.label}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>

              {isStacked && (
                <div
                  className="w-[46px] shrink-0 text-right font-mono text-[10px] font-bold tabular-nums"
                  style={{ color: meta.color }}
                >
                  {(st.metrics.hitRate * 100).toFixed(1)}%
                </div>
              )}
            </div>
          );
        })}

        {/* Bottom Physical Bus Readout / Hover Inspector */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#181c22] pt-1 font-mono text-[9.5px] tabular-nums">
          <div className="flex min-w-0 items-center gap-2 truncate">
            <span className="shrink-0 font-bold text-[#666d78]">
              {hovered ? 'PROBE' : 'BUS'}
            </span>
            {activeBusFrame?.frame ? (
              <>
                <span className="shrink-0 font-semibold text-[#e2e2dc]">
                  {fmtHexPfn(activeBusFrame.pfn, capacity)}
                </span>
                <span className="text-[#454b54]">-&gt;</span>
                <span className="shrink-0 font-bold text-[#f59e0b]">
                  {activeBusFrame.frame.label}
                </span>
                <span
                  className="shrink-0 px-1 py-0 text-[9px] font-bold text-[#08090a]"
                  style={{ backgroundColor: outcomeColor(activeBusFrame.frame.lastOutcome) }}
                >
                  {outcomeShortLabel(activeBusFrame.frame.lastOutcome)}
                </span>
                <span className="truncate text-[#8c929b]">
                  [{activeBusFrame.frame.lruType}·{activeBusFrame.frame.channel}·
                  {activeBusFrame.frame.tag}] hits={activeBusFrame.frame.accessCount} step=#
                  {activeBusFrame.frame.lastTouchStep}
                  {activeBusFrame.frame.pteYoung ? ' PTE:A=1' : ''}
                  {activeBusFrame.frame.replacedLabel
                    ? ` (evicted ${activeBusFrame.frame.replacedLabel})`
                    : ''}
                </span>
              </>
            ) : hovered ? (
              <span className="text-[#666d78]">
                {fmtHexPfn(hovered.pfn, capacity)} -&gt; [FREE PAGE FRAME]
              </span>
            ) : (
              <span className="text-[#565c66]">idle — press [SPACE] or [.] to watch physical frames flink</span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2 text-[#7a818c]">
            <span>
              used=
              <span className="text-[#e2e2dc]">
                {primaryState.metrics.fileResident + primaryState.metrics.anonResident}/{capacity}
              </span>
            </span>
            <span className="text-[#272c34]">│</span>
            <span>
              file:<span className="text-[#38bdf8]">{primaryState.metrics.fileResident}</span>
            </span>
            <span>
              anon:<span className="text-[#c084fc]">{primaryState.metrics.anonResident}</span>
            </span>
            <span className="text-[#272c34]">│</span>
            <span>
              hot:<span className="text-[#4ade80]">{primaryState.metrics.hotResident}</span>
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
