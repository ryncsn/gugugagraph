import { useState } from 'react';
import type { SimulatorSnapshot } from '../engine/simulator';
import type {
  MglruBaseSnapshot,
  MglruFgRdSnapshot,
  MglruFgSnapshot,
  MglruFolioSnapshot,
} from '../engine/types';
import { BitfieldInspector } from './BitfieldInspector';
import { GenerationRing3D } from './GenerationRing3D';
import { LogicalHotnessChart } from './LogicalHotnessChart';

interface AnatomyLabViewProps {
  snapshot: SimulatorSnapshot;
  selectedFolio: {
    folio: MglruFolioSnapshot;
    algoId: 'mglru_fg_rd' | 'mglru_fg' | 'mglru_base';
  } | null;
  onSelectFolio: (
    folio: MglruFolioSnapshot,
    algoId: 'mglru_fg_rd' | 'mglru_fg' | 'mglru_base'
  ) => void;
  onTriggerAging: () => void;
}

export function AnatomyLabView({
  snapshot,
  selectedFolio,
  onSelectFolio,
  onTriggerAging,
}: AnatomyLabViewProps) {
  const [inspectMode, setInspectMode] = useState<'fg_rd' | 'fg' | 'base'>('fg_rd');

  const fgRdSnap = snapshot.algos.mglru_fg_rd.visual as MglruFgRdSnapshot;
  const fgSnap = snapshot.algos.mglru_fg.visual as MglruFgSnapshot;
  const baseSnap = snapshot.algos.mglru_base.visual as MglruBaseSnapshot;
  const activeSnap =
    inspectMode === 'fg_rd' ? fgRdSnap : inspectMode === 'fg' ? fgSnap : baseSnap;
  const activeAlgoId: 'mglru_fg_rd' | 'mglru_fg' | 'mglru_base' =
    inspectMode === 'fg_rd'
      ? 'mglru_fg_rd'
      : inspectMode === 'fg'
        ? 'mglru_fg'
        : 'mglru_base';

  const fgRdMetrics = snapshot.algos.mglru_fg_rd.metrics;
  const fgMetrics = snapshot.algos.mglru_fg.metrics;
  const baseMetrics = snapshot.algos.mglru_base.metrics;
  const activeMetrics =
    inspectMode === 'fg_rd' ? fgRdMetrics : inspectMode === 'fg' ? fgMetrics : baseMetrics;

  return (
    <div className="flex flex-col gap-3">
      {/* Ruled Aging Pipeline Strip */}
      <div className="k-panel flex flex-wrap items-center justify-between gap-2 px-3 py-2 font-mono text-[11px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-bold text-[#4ade80]">[02]</span>
          <span className="font-semibold uppercase text-[#e2e2dc]">
            try_to_inc_max_seq() PIPELINE
          </span>
          <div className="ml-1 flex items-center divide-x divide-[#262b32] border border-[#262b32] bg-[#08090a] text-[10px]">
            <button
              type="button"
              onClick={() => setInspectMode('fg_rd')}
              className={`px-2.5 py-0.5 transition-colors ${
                inspectMode === 'fg_rd'
                  ? 'bg-[#bef264]/15 font-bold text-[#bef264]'
                  : 'text-[#7a818c] hover:text-[#dcdcd6]'
              }`}
            >
              mglru-fgrd ({(fgRdMetrics.hitRate * 100).toFixed(1)}%)
            </button>
            <button
              type="button"
              onClick={() => setInspectMode('fg')}
              className={`px-2.5 py-0.5 transition-colors ${
                inspectMode === 'fg'
                  ? 'bg-[#4ade80]/15 font-bold text-[#4ade80]'
                  : 'text-[#7a818c] hover:text-[#dcdcd6]'
              }`}
            >
              mglru-fg ({(fgMetrics.hitRate * 100).toFixed(1)}%)
            </button>
            <button
              type="button"
              onClick={() => setInspectMode('base')}
              className={`px-2.5 py-0.5 transition-colors ${
                inspectMode === 'base'
                  ? 'bg-[#38bdf8]/15 font-bold text-[#38bdf8]'
                  : 'text-[#7a818c] hover:text-[#dcdcd6]'
              }`}
            >
              Linux 7.4 ({(baseMetrics.hitRate * 100).toFixed(1)}%)
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[10px] tabular-nums">
          <span
            className={`border px-2 py-0.5 ${
              activeSnap.agedThisStep && activeSnap.pteWalkedCount > 0
                ? 'border-[#4ade80] bg-[#4ade80]/15 text-[#86efac]'
                : 'border-[#23272e] bg-[#08090a] text-[#8c929b]'
            }`}
          >
            1.walk_mm({activeSnap.pteWalkedCount})
          </span>
          <span className="text-[#4b515b]">-&gt;</span>
          <span
            className={`border px-2 py-0.5 ${
              activeSnap.agedThisStep
                ? 'border-[#f59e0b] bg-[#f59e0b]/15 text-[#fde68a]'
                : 'border-[#23272e] bg-[#08090a] text-[#8c929b]'
            }`}
          >
            2.inc_min_seq({inspectMode === 'base' ? 'refs=0, WS sticky' : 'refs<=2'})
          </span>
          <span className="text-[#4b515b]">-&gt;</span>
          <span
            className={`border px-2 py-0.5 ${
              activeSnap.agedThisStep
                ? 'border-[#4ade80] bg-[#4ade80]/15 text-[#86efac]'
                : 'border-[#23272e] bg-[#08090a] text-[#8c929b]'
            }`}
          >
            3.max_seq={activeSnap.maxSeq}
          </span>
          <span className="ml-1 border border-[#23272e] bg-[#08090a] px-2 py-0.5 text-[#c8cdd5]">
            cycles={activeMetrics.agingCycles}
            {activeSnap.lastAgingStep >= 0 && (
              <span className="text-[#666d78]">
                {' '}
                (last #{activeSnap.lastAgingStep}: {activeSnap.lastAgingReason})
              </span>
            )}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        <GenerationRing3D
          snapshot={activeSnap}
          selectedFolioId={selectedFolio?.folio.pageId ?? null}
          onSelectFolio={(f) => onSelectFolio(f, activeAlgoId)}
          onTriggerAging={onTriggerAging}
        />

        <LogicalHotnessChart
          activeSnap={activeSnap}
          mode={inspectMode}
          selectedFolioId={selectedFolio?.folio.pageId ?? null}
          onSelectFolio={(f) => onSelectFolio(f, activeAlgoId)}
        />
      </div>

      <BitfieldInspector
        folio={selectedFolio?.folio ?? null}
        activeSnap={activeSnap}
        mode={inspectMode}
      />
    </div>
  );
}
