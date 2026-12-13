import { useCallback, useEffect, useRef, useState } from 'react';
import { PlatformHeader } from '../../platform/PlatformHeader';
import { AnatomyLabView } from './components/AnatomyLabView';
import { ArenaView } from './components/ArenaView';
import { BenchmarkMatrixView } from './components/BenchmarkMatrixView';
import { MechanicsGuideView, type CuratedScenario } from './components/MechanicsGuideView';
import { TelemetryLabView } from './components/TelemetryLabView';
import { TransportDeck } from './components/TransportDeck';
import {
  MultiAlgoSimulator,
  type SimulatorConfig,
  type SimulatorSnapshot,
} from './engine/simulator';
import type { AlgoId, MglruFolioSnapshot, PageAccessRequest } from './engine/types';
import { getWorkloadConfig, type WorkloadId } from './engine/workloads';

type TabId = 'arena' | 'anatomy' | 'telemetry' | 'guide';

const TABS: Array<{ id: TabId; keyHint: string; label: string; short: string }> = [
  { id: 'arena', keyHint: '1', label: 'MATRIX & ARENA', short: 'ARENA' },
  { id: 'anatomy', keyHint: '2', label: '3D RING & AGING', short: '3D/AGE' },
  { id: 'telemetry', keyHint: '3', label: 'OSCILLOSCOPE', short: 'SCOPE' },
  { id: 'guide', keyHint: '4', label: 'PROOFS & SPEC', short: 'SPEC' },
];

const DEFAULT_CONFIG: SimulatorConfig = {
  workloadId: 'zipf_stall',
  capacity: 128,
  zipfTheta: 1.1,
  swappiness: 100,
  channelMode: 'auto',
  enableShadowRefault: true,
  seed: 0x20261209,
};

function warmupStepsFor(cfg: SimulatorConfig): number {
  // Ensure RAM fills and completes initial turnovers / first shift before landing in Live Arena.
  if (cfg.workloadId === 'zipf_stall') {
    return Math.max(1000, cfg.capacity * 20);
  }
  if (cfg.workloadId === 'zipf_fio') {
    return Math.max(480, cfg.capacity * 30);
  }
  return Math.max(240, cfg.capacity * 14);
}

export function MemoryEvictionWorkspace() {
  const [config, setConfig] = useState<SimulatorConfig>(DEFAULT_CONFIG);
  const [activeTab, setActiveTab] = useState<TabId>('arena');
  const [focusedAlgo, setFocusedAlgo] = useState<AlgoId>('mglru_fg_rd');
  const [compareMode, setCompareMode] = useState(false);
  const [compareAlgos, setCompareAlgos] = useState<AlgoId[]>(['mglru_fg_rd', 'mglru_fg']);
  const [showHero, setShowHero] = useState(true);
  const [isPlaying, setIsPlaying] = useState(true);
  const [speedOps, setSpeedOps] = useState(4);
  const [selectedFolio, setSelectedFolio] = useState<{
    folio: MglruFolioSnapshot;
    algoId: 'mglru_fg_rd' | 'mglru_fg' | 'mglru_base';
  } | null>(null);

  const simRef = useRef<MultiAlgoSimulator | null>(null);
  if (!simRef.current) {
    const sim = new MultiAlgoSimulator(DEFAULT_CONFIG);
    sim.stepMany(warmupStepsFor(DEFAULT_CONFIG));
    simRef.current = sim;
  }

  const [snapshot, setSnapshot] = useState<SimulatorSnapshot>(() =>
    simRef.current!.getSnapshot()
  );

  const syncSnapshot = useCallback(() => {
    const snap = simRef.current!.getSnapshot();
    setSnapshot(snap);
    setSelectedFolio((prev) => {
      if (!prev) return null;
      const visual = snap.algos[prev.algoId].visual;
      if (
        visual.kind !== 'mglru_fg_rd' &&
        visual.kind !== 'mglru_fg' &&
        visual.kind !== 'mglru_base'
      ) {
        return null;
      }
      const updated = visual.generations
        .flatMap((g) => g.folios)
        .find((f) => f.pageId === prev.folio.pageId);
      return updated ? { folio: updated, algoId: prev.algoId } : null;
    });
  }, []);

  useEffect(() => {
    if (!isPlaying) return;
    const tickMs = speedOps <= 15 ? Math.round(1000 / speedOps) : 33;
    const opsPerTick = speedOps <= 15 ? 1 : Math.max(1, Math.round((speedOps * tickMs) / 1000));

    const timer = window.setInterval(() => {
      simRef.current!.stepMany(opsPerTick);
      syncSnapshot();
    }, tickMs);

    return () => window.clearInterval(timer);
  }, [isPlaying, speedOps, syncSnapshot]);

  const handleStep = useCallback(
    (n: number) => {
      simRef.current!.stepMany(n);
      syncSnapshot();
    },
    [syncSnapshot]
  );

  const handleReset = useCallback(() => {
    setIsPlaying(false);
    setSelectedFolio(null);
    simRef.current!.reset();
    syncSnapshot();
  }, [syncSnapshot]);

  const handleTriggerAging = useCallback(() => {
    simRef.current!.triggerMglruAging();
    syncSnapshot();
  }, [syncSnapshot]);

  const handleUpdateConfig = useCallback((partial: Partial<SimulatorConfig>) => {
    setSelectedFolio(null);
    setConfig((prev) => {
      const next = { ...prev, ...partial };
      if (!getWorkloadConfig(next.workloadId).supportsChannelSelect) {
        next.channelMode = 'auto';
      }
      simRef.current!.reset(next);
      simRef.current!.stepMany(warmupStepsFor(next));
      setSnapshot(simRef.current!.getSnapshot());
      return next;
    });
  }, []);

  const handleInjectCustom = useCallback(
    (reqs: Array<Omit<PageAccessRequest, 'step'>>, stepNow = false) => {
      if (stepNow && reqs.length === 1) {
        simRef.current!.stepCustom(reqs[0]);
      } else {
        simRef.current!.enqueueCustom(reqs);
        simRef.current!.stepMany(Math.min(reqs.length, 1));
      }
      syncSnapshot();
    },
    [syncSnapshot]
  );

  const handleSelectFromMatrix = useCallback(
    (workloadId: WorkloadId, algoId?: AlgoId) => {
      if (algoId) {
        setFocusedAlgo(algoId);
        if (compareMode && !compareAlgos.includes(algoId)) {
          setCompareAlgos((prev) => [...prev, algoId]);
        }
      }
      if (workloadId !== config.workloadId) {
        handleUpdateConfig({ workloadId });
      }
    },
    [compareAlgos, compareMode, config.workloadId, handleUpdateConfig]
  );

  const handleSelectAlgoFromMatrix = useCallback(
    (algoId: AlgoId) => {
      setFocusedAlgo(algoId);
      if (compareMode && !compareAlgos.includes(algoId)) {
        setCompareAlgos((prev) => [...prev, algoId]);
      }
    },
    [compareAlgos, compareMode]
  );

  const handleLaunchScenario = useCallback(
    (scenario: CuratedScenario) => {
      setIsPlaying(true);
      setSelectedFolio(null);
      const next: SimulatorConfig = { ...config, ...scenario.config };
      if (!getWorkloadConfig(next.workloadId).supportsChannelSelect) {
        next.channelMode = 'auto';
      }
      setConfig(next);
      setFocusedAlgo(scenario.visibleAlgos[0] ?? 'mglru_fg');
      setCompareAlgos(scenario.visibleAlgos.slice(0, 2));
      setCompareMode(false);
      simRef.current!.reset(next);
      simRef.current!.stepMany(scenario.warmupSteps);
      syncSnapshot();
      setActiveTab(scenario.targetTab);
    },
    [config, syncSnapshot]
  );

  const handleSelectFolio = useCallback(
    (folio: MglruFolioSnapshot, algoId: 'mglru_fg_rd' | 'mglru_fg' | 'mglru_base') => {
      setSelectedFolio({ folio, algoId });
    },
    []
  );

  // Hacker keyboard navigation: Space (run/halt), . (+1), > (+10), a (aging), r (reset), 1-5 (tabs)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'SELECT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.code === 'Space') {
        e.preventDefault();
        setIsPlaying((p) => !p);
      } else if (e.key === '.') {
        e.preventDefault();
        handleStep(1);
      } else if (e.key === '>') {
        e.preventDefault();
        handleStep(10);
      } else if (e.key === 'a' || e.key === 'A') {
        e.preventDefault();
        handleTriggerAging();
      } else if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        handleReset();
      } else if (e.key === 'c' || e.key === 'C') {
        e.preventDefault();
        setCompareMode((v) => !v);
      } else if (e.key >= '1' && e.key <= '4') {
        const idx = Number(e.key) - 1;
        if (TABS[idx]) setActiveTab(TABS[idx].id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleStep, handleTriggerAging, handleReset]);

  return (
    <div className="min-h-screen pb-10">
      <PlatformHeader
        activeModuleId="memory-eviction"
        step={snapshot.step}
        capacity={config.capacity}
        phaseLabel={snapshot.phaseLabel}
        isPlaying={isPlaying}
      />

      <main className="mx-auto flex max-w-[1640px] flex-col gap-3 px-4 pt-3">
        {/* Production-Intro Hero Banner (Geek / Linux Kernel Instrument Style) */}
        {showHero ? (
          <section className="k-panel relative overflow-hidden border-t-2 border-t-[#4ade80]">
            <div
              className="pointer-events-none absolute inset-0 opacity-45"
              style={{
                backgroundImage:
                  'linear-gradient(120deg, rgba(74,222,128,0.06) 0%, rgba(190,242,100,0.03) 38%, rgba(56,189,248,0.05) 100%)',
              }}
            />
            <div className="relative flex flex-col gap-4 px-5 py-4 lg:flex-row lg:items-center lg:justify-between lg:gap-6">
              <div className="min-w-0 flex-1">
                <div className="mb-2 flex flex-wrap items-center gap-2 font-mono text-[10px] uppercase tracking-wider">
                  <span className="border border-[#4ade80]/50 bg-[#0d1810] px-1.5 py-0.5 font-bold text-[#4ade80]">
                    LINUX MM / VMSCAN LAB
                  </span>
                  <span className="border border-[#38bdf8]/40 bg-[#0a131a] px-1.5 py-0.5 text-[#7dd3fc]">
                    MAINLINE BASELINE: LINUX 7.4
                  </span>
                  <span className="hidden text-[#666d78] sm:inline">
                    // MGLRU-FG (v9) · MGLRU-FGRD · 9 POLICIES IN SANDBOXED LinuxMMModel
                  </span>
                </div>

                <h1 className="font-prose text-3xl font-bold leading-[1.08] tracking-[-0.03em] text-[#f4f4ef] sm:text-4xl lg:text-[42px]">
                  Inside Linux{' '}
                  <span className="text-[#4ade80]">Page Reclaim</span>
                  <span className="block text-xl font-semibold tracking-[-0.02em] text-[#c8cdd5] sm:mt-1 sm:text-2xl lg:text-[26px]">
                    Watch <code className="font-mono text-[#e2e2dc]">vmscan</code> think —{' '}
                    <span className="text-[#bef264]">lockless, live, folio by folio.</span>
                  </span>
                </h1>

                <p className="font-prose mt-2.5 max-w-3xl text-[13.5px] leading-relaxed text-[#9ca3af] sm:text-[14.5px]">
                  An interactive kernel memory eviction workbench comparing{' '}
                  <strong className="font-semibold text-[#4ade80]">MGLRU-FG</strong> and{' '}
                  <strong className="font-semibold text-[#bef264]">MGLRU-FGRD</strong> head-to-head
                  against{' '}
                  <strong className="font-semibold text-[#7dd3fc]">Linux 7.4 Mainline MGLRU</strong>,{' '}
                  <span className="text-[#d4d4cc]">CLRU, ARC, SIEVE, LFU, LRU, and MRU</span>. Every
                  policy runs inside an isolated <code className="text-[#e2e2dc]">LinuxMMModel</code>{' '}
                  with simulated 2-level page tables, RMAP walks, shadow XArrays, and live physical
                  DRAM frames — exposing exactly why lockless promotion and refault-distance
                  activation slash disk I/O and eliminate LRU stalls.
                </p>
              </div>

              {/* Right: 3 Crisp Kernel Engineering Spec Pillars + Collapse Control */}
              <div className="flex shrink-0 flex-col items-stretch gap-2 lg:w-[390px] xl:w-[440px]">
                <div className="grid grid-cols-3 gap-2 font-mono">
                  <div className="k-inset border-t-2 border-t-[#4ade80]/70 px-2.5 py-2">
                    <div className="text-[13px] font-bold text-[#4ade80]">0 lru_lock</div>
                    <div className="mt-0.5 text-[9.5px] uppercase text-[#d4d4cc]">Lockless Hits</div>
                    <div className="font-prose mt-1 text-[10.5px] leading-snug text-[#7a818c]">
                      Atomic <code className="text-[9.5px]">try_cmpxchg</code> &amp; lazy gen promotion
                    </div>
                  </div>
                  <div className="k-inset border-t-2 border-t-[#38bdf8]/70 px-2.5 py-2">
                    <div className="text-[13px] font-bold text-[#38bdf8]">3-bit Refs</div>
                    <div className="mt-0.5 text-[9.5px] uppercase text-[#d4d4cc]">vs Linux 7.4</div>
                    <div className="font-prose mt-1 text-[10.5px] leading-snug text-[#7a818c]">
                      Unified 0..7 scale replaces sticky <code className="text-[9.5px]">PG_ws</code>
                    </div>
                  </div>
                  <div className="k-inset border-t-2 border-t-[#bef264]/70 px-2.5 py-2">
                    <div className="text-[13px] font-bold text-[#bef264]">Evict RD</div>
                    <div className="mt-0.5 text-[9.5px] uppercase text-[#d4d4cc]">FGRD Fix</div>
                    <div className="font-prose mt-1 text-[10.5px] leading-snug text-[#7a818c]">
                      Drops 4× scan shadow wraps &amp; rescues FD loops
                    </div>
                  </div>
                </div>
                <div className="flex items-center justify-between font-mono text-[10px] text-[#666d78]">
                  <span>RAM: 64 / 128 / 256p · MIN_LRU_BATCH = 16</span>
                  <button
                    type="button"
                    onClick={() => setShowHero(false)}
                    className="border border-[#262b32] bg-[#0a0c0e] px-2 py-0.5 text-[9.5px] text-[#8c929b] hover:border-[#3d4450] hover:text-[#e2e2dc]"
                  >
                    [HIDE INTRO]
                  </button>
                </div>
              </div>
            </div>
          </section>
        ) : (
          <div className="k-panel flex items-center justify-between px-3 py-1 font-mono text-[10px] text-[#7a818c]">
            <span>
              <span className="font-bold text-[#4ade80]">Inside Linux Page Reclaim</span> · Mainline
              baseline: <span className="text-[#7dd3fc]">Linux 7.4</span> · MGLRU-FG (v9) vs
              MGLRU-FGRD
            </span>
            <button
              type="button"
              onClick={() => setShowHero(true)}
              className="border border-[#262b32] bg-[#0a0c0e] px-2 py-0 text-[9.5px] text-[#9ca3af] hover:text-[#e2e2dc]"
            >
              [SHOW INTRO]
            </button>
          </div>
        )}

        {/* Sharp Ruled Tab Bar + Live Top-4 Readout */}
        <nav className="flex flex-wrap items-end justify-between gap-2 border-b border-[#242930]">
          <div className="flex flex-wrap items-center">
            {TABS.map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`flex items-center gap-1.5 border-x border-t px-3 py-1.5 font-mono text-[11px] tracking-wide transition-colors -mb-px ${
                    active
                      ? 'border-[#333942] border-b-[#0a0b0c] bg-[#121519] font-bold text-[#4ade80]'
                      : 'border-transparent text-[#7a818c] hover:text-[#d4d4cc]'
                  }`}
                >
                  <span className={active ? 'text-[#4ade80]/70' : 'text-[#4b515b]'}>
                    [{tab.keyHint}]
                  </span>
                  <span className="hidden sm:inline">{tab.label}</span>
                  <span className="sm:hidden">{tab.short}</span>
                </button>
              );
            })}
          </div>

          <div className="mb-1.5 hidden items-center divide-x divide-[#242930] border border-[#242930] bg-[#0c0e10] font-mono text-[10.5px] tabular-nums xl:flex">
            <span className="px-2.5 py-0.5 text-[#bef264]">
              MGLRU-FGRD {(snapshot.algos.mglru_fg_rd.metrics.hitRate * 100).toFixed(1)}%
            </span>
            <span className="px-2.5 py-0.5 text-[#4ade80]">
              MGLRU-FG {(snapshot.algos.mglru_fg.metrics.hitRate * 100).toFixed(1)}%
            </span>
            <span className="px-2.5 py-0.5 text-[#38bdf8]">
              MGLRU 7.4 {(snapshot.algos.mglru_base.metrics.hitRate * 100).toFixed(1)}%
            </span>
            <span className="px-2.5 py-0.5 text-[#f59e0b]">
              CLRU {(snapshot.algos.clru.metrics.hitRate * 100).toFixed(1)}%
            </span>
            <span className="px-2.5 py-0.5 text-[#8c929b]">
              LRU {(snapshot.algos.plain_lru.metrics.hitRate * 100).toFixed(1)}%
            </span>
          </div>
        </nav>

        {(activeTab === 'anatomy' || activeTab === 'telemetry') && (
          <TransportDeck
            config={config}
            isPlaying={isPlaying}
            speedOps={speedOps}
            lastRequest={snapshot.lastRequest}
            onTogglePlay={() => setIsPlaying((p) => !p)}
            onStep={handleStep}
            onReset={handleReset}
            onTriggerAging={handleTriggerAging}
            onChangeSpeed={setSpeedOps}
            onUpdateConfig={handleUpdateConfig}
            onInjectCustom={handleInjectCustom}
          />
        )}

        <div key={activeTab} className="panel-fade-in flex flex-col gap-3">
          {activeTab === 'arena' && (
            <BenchmarkMatrixView
              activeWorkloadId={config.workloadId}
              focusedAlgo={focusedAlgo}
              capacity={config.capacity}
              swappiness={config.swappiness}
              enableShadowRefault={config.enableShadowRefault}
              onSelectWorkload={handleSelectFromMatrix}
              onSelectAlgo={handleSelectAlgoFromMatrix}
              onChangeCapacity={(capacity) => handleUpdateConfig({ capacity })}
              onChangeSwappiness={(swappiness) => handleUpdateConfig({ swappiness })}
            >
              <TransportDeck
                config={config}
                isPlaying={isPlaying}
                speedOps={speedOps}
                lastRequest={snapshot.lastRequest}
                onTogglePlay={() => setIsPlaying((p) => !p)}
                onStep={handleStep}
                onReset={handleReset}
                onTriggerAging={handleTriggerAging}
                onChangeSpeed={setSpeedOps}
                onUpdateConfig={handleUpdateConfig}
                onInjectCustom={handleInjectCustom}
              />
              <ArenaView
                snapshot={snapshot}
                focusedAlgo={focusedAlgo}
                compareMode={compareMode}
                compareAlgos={compareAlgos}
                selectedFolio={selectedFolio}
                onSelectFocusedAlgo={setFocusedAlgo}
                onToggleCompareMode={() => setCompareMode((v) => !v)}
                onChangeCompareAlgos={setCompareAlgos}
                onSelectFolio={handleSelectFolio}
                onOpenAnatomy={() => setActiveTab('anatomy')}
              />
            </BenchmarkMatrixView>
          )}

          {activeTab === 'anatomy' && (
            <AnatomyLabView
              snapshot={snapshot}
              selectedFolio={selectedFolio}
              onSelectFolio={handleSelectFolio}
              onTriggerAging={handleTriggerAging}
            />
          )}

          {activeTab === 'telemetry' && <TelemetryLabView snapshot={snapshot} />}

          {activeTab === 'guide' && (
            <MechanicsGuideView onLaunchScenario={handleLaunchScenario} />
          )}
        </div>
      </main>

      <footer className="mx-auto mt-6 flex max-w-[1640px] flex-wrap items-center justify-between gap-2 border-t border-[#1a1e24] px-4 py-3 font-mono text-[10px] text-[#4b515b]">
        <span>gugugagraph · LinuxMMModel page reclaim workbench</span>
        <span>Linux 7.4 baseline · MGLRU-FG (29d1ecb0) · MGLRU-FGRD (61e84896)</span>
      </footer>
    </div>
  );
}
