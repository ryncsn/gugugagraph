import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import * as d3 from 'd3';
import { ALGO_META, ALL_ALGO_IDS } from '../engine/algorithms';
import type {
  BenchmarkWorkerRequest,
  BenchmarkWorkerResponse,
} from '../engine/benchmark.worker';
import {
  runCapacitySweep,
  runHeadToHeadBenchmark,
  runZipfSweep,
  type BenchmarkRow,
  type CapacitySweepPoint,
  type ZipfSweepPoint,
} from '../engine/simulator';
import type { AlgoId } from '../engine/types';
import { WORKLOAD_LIST, type WorkloadId } from '../engine/workloads';

const ZIPF_THETAS = [0.7, 0.85, 1.0, 1.15, 1.3, 1.45];
const AUTO_CYCLE_MS = 5_000;
type MatrixMetric = 'hitRate' | 'io' | 'iops' | 'cost' | 'lock';
const MATRIX_METRIC_TABS: ReadonlyArray<readonly [MatrixMetric, string, string]> = [
  ['hitRate', 'hit%', 'Cache Hit Ratio (higher = better)'],
  ['io', 'miss/io%', 'Miss / Storage-Swap IO Ratio (lower = better)'],
  ['iops', 'est.iops', 'Est. Throughput @ 50:1 miss/hit (higher = better)'],
  ['cost', 'cost', 'MM Cost: scan×1 + rmap×10 + lru_lock×10 (lower = better)'],
  ['lock', 'lock/op', 'Pure lruvec->lru_lock acquires / op (lower = better)'],
];

interface CachedMatrixBundle {
  rows: BenchmarkRow[];
  zipf: ZipfSweepPoint[];
  elapsedMs: number;
}

interface CachedMrcBundle {
  points: CapacitySweepPoint[];
  elapsedMs: number;
}

// Session caches so switching between Arena and Benchmark Matrix with identical params is 0ms instant
const matrixResultCache = new Map<string, CachedMatrixBundle>();
const mrcResultCache = new Map<string, CachedMrcBundle>();

function makeMatrixCacheKey(
  capacity: number,
  steps: number,
  swappiness: number,
  enableShadowRefault: boolean
): string {
  return `${capacity}|${steps}|${swappiness}|${enableShadowRefault ? 1 : 0}`;
}

function makeMrcCacheKey(
  mrcWorkload: WorkloadId,
  capacity: number,
  steps: number,
  swappiness: number,
  enableShadowRefault: boolean
): string {
  return `${mrcWorkload}|${capacity}|${steps}|${swappiness}|${enableShadowRefault ? 1 : 0}`;
}

interface BenchmarkMatrixViewProps {
  activeWorkloadId: WorkloadId;
  focusedAlgo: AlgoId;
  capacity: number;
  swappiness: number;
  enableShadowRefault: boolean;
  onSelectWorkload: (workloadId: WorkloadId, algoId?: AlgoId) => void;
  onSelectAlgo: (algoId: AlgoId) => void;
  onChangeCapacity: (capacity: number) => void;
  onChangeSwappiness: (swappiness: number) => void;
  /** Live Arena stage rendered directly underneath the Matrix table and above the Sweep charts */
  children?: ReactNode;
}

export function BenchmarkMatrixView({
  activeWorkloadId,
  focusedAlgo,
  capacity,
  swappiness,
  enableShadowRefault,
  onSelectWorkload,
  onSelectAlgo,
  onChangeCapacity,
  onChangeSwappiness,
  children,
}: BenchmarkMatrixViewProps) {
  const [steps, setSteps] = useState(4000);
  const [cellMetric, setCellMetric] = useState<MatrixMetric>('hitRate');
  const [autoCycle, setAutoCycle] = useState(true);
  const [isMatrixHovered, setIsMatrixHovered] = useState(false);
  const [cycleGen, setCycleGen] = useState(0);
  const [metricFlipGen, setMetricFlipGen] = useState(0);
  const [mrcWorkload, setMrcWorkload] = useState<WorkloadId>(activeWorkloadId);
  const [matrixCollapsed, setMatrixCollapsed] = useState(false);
  const [runNonce, setRunNonce] = useState(0);

  const remainingMsRef = useRef(AUTO_CYCLE_MS);
  const cycleStartedAtRef = useRef<number | null>(null);

  // Follow active workload into the MRC sweep chart automatically
  useEffect(() => {
    setMrcWorkload(activeWorkloadId);
  }, [activeWorkloadId]);

  const [matrixRows, setMatrixRows] = useState<BenchmarkRow[]>([]);
  const [zipfPoints, setZipfPoints] = useState<ZipfSweepPoint[]>([]);
  const [matrixElapsedMs, setMatrixElapsedMs] = useState<number | null>(null);
  const [matrixProgress, setMatrixProgress] = useState<{
    running: boolean;
    completed: number;
    total: number;
    label: string;
  }>({ running: false, completed: 0, total: WORKLOAD_LIST.length + ZIPF_THETAS.length, label: '' });

  const [mrcPoints, setMrcPoints] = useState<CapacitySweepPoint[]>([]);
  const [mrcProgress, setMrcProgress] = useState<{
    running: boolean;
    completed: number;
    total: number;
  }>({ running: false, completed: 0, total: 6 });

  const matrixJobIdRef = useRef(0);
  const mrcJobIdRef = useRef(0);

  const mrcCaps = useMemo(() => {
    // Keep all simulated RAM capacities >= 64p (aligned with fixed MIN_LRU_BATCH = 16)
    if (capacity <= 64) return [64, 80, 96, 128, 192, 256];
    if (capacity <= 128) return [64, 96, 128, 160, 192, 256];
    return [64, 128, 192, 256, 320, 384];
  }, [capacity]);

  // Worker #1: Asynchronous non-blocking 9x9 Matrix + Zipf Sweep (streams rows progressively)
  useEffect(() => {
    const cacheKey = makeMatrixCacheKey(capacity, steps, swappiness, enableShadowRefault);
    const cached = matrixResultCache.get(cacheKey);
    if (cached) {
      setMatrixRows(cached.rows);
      setZipfPoints(cached.zipf);
      setMatrixElapsedMs(cached.elapsedMs);
      setMatrixProgress({
        running: false,
        completed: WORKLOAD_LIST.length + ZIPF_THETAS.length,
        total: WORKLOAD_LIST.length + ZIPF_THETAS.length,
        label: 'cached',
      });
      return;
    }

    const jobId = ++matrixJobIdRef.current;
    const workloadIds = WORKLOAD_LIST.map((w) => w.id);
    const totalTasks = workloadIds.length + ZIPF_THETAS.length;
    setMatrixRows([]);
    setZipfPoints([]);
    setMatrixElapsedMs(null);
    setMatrixProgress({
      running: true,
      completed: 0,
      total: totalTasks,
      label: workloadIds[0] ?? '',
    });

    const collectedRows: BenchmarkRow[] = [];
    const collectedZipf: ZipfSweepPoint[] = [];

    if (typeof Worker !== 'undefined') {
      const worker = new Worker(new URL('../engine/benchmark.worker.ts', import.meta.url), {
        type: 'module',
      });

      worker.onmessage = (ev: MessageEvent<BenchmarkWorkerResponse>) => {
        const msg = ev.data;
        if (msg.jobId !== matrixJobIdRef.current) return;

        if (msg.kind === 'row') {
          collectedRows.push(msg.row);
          setMatrixRows([...collectedRows]);
          setMatrixProgress({
            running: true,
            completed: msg.completed,
            total: msg.total,
            label: msg.nextLabel,
          });
        } else if (msg.kind === 'zipf_point') {
          collectedZipf.push(msg.point);
          setZipfPoints([...collectedZipf]);
          setMatrixProgress({
            running: true,
            completed: msg.completed,
            total: msg.total,
            label: `zipf θ=${msg.point.theta.toFixed(2)}`,
          });
        } else if (msg.kind === 'matrix_done') {
          matrixResultCache.set(cacheKey, {
            rows: collectedRows,
            zipf: collectedZipf,
            elapsedMs: msg.elapsedMs,
          });
          setMatrixElapsedMs(msg.elapsedMs);
          setMatrixProgress({
            running: false,
            completed: totalTasks,
            total: totalTasks,
            label: 'done',
          });
          worker.terminate();
        }
      };

      const req: BenchmarkWorkerRequest = {
        kind: 'run_matrix_and_zipf',
        jobId,
        workloadIds,
        thetas: ZIPF_THETAS,
        capacity,
        steps,
        enableShadowRefault,
        swappiness,
      };
      worker.postMessage(req);

      return () => {
        worker.terminate();
      };
    }

    // Fallback for environments without Web Workers
    const t0 = performance.now();
    const rows = runHeadToHeadBenchmark(workloadIds, capacity, steps, enableShadowRefault, swappiness);
    const zipf = runZipfSweep(capacity, ZIPF_THETAS, steps, enableShadowRefault);
    const elapsedMs = Math.round(performance.now() - t0);
    matrixResultCache.set(cacheKey, { rows, zipf, elapsedMs });
    setMatrixRows(rows);
    setZipfPoints(zipf);
    setMatrixElapsedMs(elapsedMs);
    setMatrixProgress({ running: false, completed: totalTasks, total: totalTasks, label: 'done' });
    return undefined;
  }, [capacity, steps, swappiness, enableShadowRefault, runNonce]);

  // Worker #2: Independent asynchronous MRC Capacity Sweep (changing mrcWorkload never reruns Matrix/Zipf!)
  useEffect(() => {
    const cacheKey = makeMrcCacheKey(mrcWorkload, capacity, steps, swappiness, enableShadowRefault);
    const cached = mrcResultCache.get(cacheKey);
    if (cached) {
      setMrcPoints(cached.points);
      setMrcProgress({ running: false, completed: mrcCaps.length, total: mrcCaps.length });
      return;
    }

    const jobId = ++mrcJobIdRef.current;
    setMrcPoints([]);
    setMrcProgress({ running: true, completed: 0, total: mrcCaps.length });
    const collected: CapacitySweepPoint[] = [];

    if (typeof Worker !== 'undefined') {
      const worker = new Worker(new URL('../engine/benchmark.worker.ts', import.meta.url), {
        type: 'module',
      });

      worker.onmessage = (ev: MessageEvent<BenchmarkWorkerResponse>) => {
        const msg = ev.data;
        if (msg.jobId !== mrcJobIdRef.current) return;
        if (msg.kind === 'mrc_point') {
          collected.push(msg.point);
          setMrcPoints([...collected]);
          setMrcProgress({ running: true, completed: msg.completed, total: msg.total });
        } else if (msg.kind === 'mrc_done') {
          mrcResultCache.set(cacheKey, { points: collected, elapsedMs: msg.elapsedMs });
          setMrcProgress({ running: false, completed: mrcCaps.length, total: mrcCaps.length });
          worker.terminate();
        }
      };

      const req: BenchmarkWorkerRequest = {
        kind: 'run_mrc',
        jobId,
        mrcWorkload,
        mrcCaps,
        steps,
        enableShadowRefault,
        refCapacity: capacity,
        swappiness,
      };
      worker.postMessage(req);

      return () => {
        worker.terminate();
      };
    }

    const t0 = performance.now();
    const pts = runCapacitySweep(mrcWorkload, mrcCaps, steps, enableShadowRefault, capacity, swappiness);
    mrcResultCache.set(cacheKey, { points: pts, elapsedMs: Math.round(performance.now() - t0) });
    setMrcPoints(pts);
    setMrcProgress({ running: false, completed: mrcCaps.length, total: mrcCaps.length });
    return undefined;
  }, [mrcWorkload, mrcCaps, capacity, steps, swappiness, enableShadowRefault, runNonce]);

  const handleForceRerun = () => {
    matrixResultCache.delete(makeMatrixCacheKey(capacity, steps, swappiness, enableShadowRefault));
    mrcResultCache.delete(
      makeMrcCacheKey(mrcWorkload, capacity, steps, swappiness, enableShadowRefault)
    );
    setRunNonce((n) => n + 1);
  };

  const rowsById = useMemo(
    () => new Map(matrixRows.map((r) => [r.workloadId, r])),
    [matrixRows]
  );

  const isRunningAny = matrixProgress.running || mrcProgress.running;
  const pctDone =
    matrixProgress.total > 0
      ? Math.round((matrixProgress.completed / matrixProgress.total) * 100)
      : 0;

  const canAutoTick =
    autoCycle &&
    !isMatrixHovered &&
    !matrixCollapsed &&
    !matrixProgress.running &&
    matrixRows.length > 0;

  const handleSelectMetric = (next: MatrixMetric) => {
    if (next === cellMetric) return;
    remainingMsRef.current = AUTO_CYCLE_MS;
    cycleStartedAtRef.current = null;
    setCellMetric(next);
    setCycleGen((g) => g + 1);
    setMetricFlipGen((g) => g + 1);
  };

  const handleToggleAutoCycle = () => {
    remainingMsRef.current = AUTO_CYCLE_MS;
    cycleStartedAtRef.current = null;
    setAutoCycle((v) => !v);
    setCycleGen((g) => g + 1);
  };

  // Reset countdown cleanly whenever a new matrix sweep finishes
  useEffect(() => {
    if (matrixProgress.running) {
      remainingMsRef.current = AUTO_CYCLE_MS;
      cycleStartedAtRef.current = null;
      setCycleGen((g) => g + 1);
    }
  }, [matrixProgress.running]);

  // Auto-cycle matrix metric tabs every 5s; freezes cleanly while hovered, collapsed, or computing
  useEffect(() => {
    if (!canAutoTick) {
      if (cycleStartedAtRef.current !== null) {
        const elapsed = performance.now() - cycleStartedAtRef.current;
        remainingMsRef.current = Math.max(250, remainingMsRef.current - elapsed);
        cycleStartedAtRef.current = null;
      }
      return;
    }

    cycleStartedAtRef.current = performance.now();
    const waitMs = remainingMsRef.current;
    const timer = window.setTimeout(() => {
      remainingMsRef.current = AUTO_CYCLE_MS;
      cycleStartedAtRef.current = null;
      setCellMetric((prev) => {
        const idx = MATRIX_METRIC_TABS.findIndex(([k]) => k === prev);
        return MATRIX_METRIC_TABS[(idx + 1) % MATRIX_METRIC_TABS.length][0];
      });
      setCycleGen((g) => g + 1);
      setMetricFlipGen((g) => g + 1);
    }, waitMs);

    return () => {
      window.clearTimeout(timer);
      if (cycleStartedAtRef.current !== null) {
        const elapsed = performance.now() - cycleStartedAtRef.current;
        remainingMsRef.current = Math.max(250, remainingMsRef.current - elapsed);
        cycleStartedAtRef.current = null;
      }
    };
  }, [canAutoTick, cellMetric, cycleGen]);

  return (
    <div className="flex flex-col gap-3">
      {/* TOP: Unified Async Benchmark Matrix */}
      <div
        className="k-panel panel-fade-in overflow-hidden"
        onMouseEnter={() => setIsMatrixHovered(true)}
        onMouseLeave={() => setIsMatrixHovered(false)}
      >
        {/* Matrix Control Header */}
        <div className="k-panel-bar flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 font-mono text-[11px]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-bold text-[#4ade80]">[MATRIX]</span>
            <span className="font-bold uppercase text-[#e2e2dc]">
              {WORKLOAD_LIST.length}x{ALL_ALGO_IDS.length} BENCHMARK SUITE
            </span>
            {isRunningAny ? (
              <span className="border border-[#f59e0b]/50 bg-[#1a1409] px-1.5 py-0 text-[10px] font-semibold text-[#fbbf24] tabular-nums">
                WORKER {matrixProgress.completed}/{matrixProgress.total} ({pctDone}%)
                {matrixProgress.running && matrixProgress.label ? ` · ${matrixProgress.label}` : ''}
              </span>
            ) : (
              <span className="border border-[#4ade80]/40 bg-[#0d1810] px-1.5 py-0 text-[10px] text-[#4ade80] tabular-nums">
                {matrixElapsedMs !== null ? `${matrixElapsedMs}ms worker` : 'ready'}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
            <label className="flex items-center border border-[#262b32] bg-[#08090a]">
              <span className="border-r border-[#232830] px-1.5 py-0.5 text-[#666d78]">RAM</span>
              <select
                value={capacity}
                onChange={(e) => onChangeCapacity(Number(e.target.value))}
                className="bg-[#08090a] px-1.5 py-0.5 font-semibold text-[#f59e0b] outline-none"
              >
                {[64, 128, 256].map((c) => (
                  <option key={c} value={c} className="bg-[#0c0e10]">
                    {c}p
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center border border-[#262b32] bg-[#08090a]">
              <span className="border-r border-[#232830] px-1.5 py-0.5 text-[#666d78]">vm.sw</span>
              <select
                value={swappiness}
                onChange={(e) => onChangeSwappiness(Number(e.target.value))}
                className="bg-[#08090a] px-1.5 py-0.5 font-semibold text-[#f59e0b] outline-none"
              >
                {[0, 1, 60, 100, 150, 200].map((s) => (
                  <option key={s} value={s} className="bg-[#0c0e10]">
                    {s === 0 ? '0 (off)' : s}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center border border-[#262b32] bg-[#08090a]">
              <span className="border-r border-[#232830] px-1.5 py-0.5 text-[#666d78]">OPS</span>
              <select
                value={steps}
                onChange={(e) => setSteps(Number(e.target.value))}
                className="bg-[#08090a] px-1.5 py-0.5 text-[#38bdf8] outline-none"
              >
                {[2000, 4000, 6000, 8000].map((n) => (
                  <option key={n} value={n} className="bg-[#0c0e10]">
                    {n}
                  </option>
                ))}
              </select>
            </label>

            <span
              className="inline-flex items-center gap-1 border border-[#2a2f37] bg-[#0b0d10] px-1.5 py-0.5 text-[9.5px] text-[#9ca3af]"
              title="Hit-rate color ramp: green (>=50%, faded by gap to row leader), gradually shifting yellow to amber from 50% down to 33%, and flagged red (!) below 33% for severe stalls"
            >
              <span
                className="inline-block h-2 w-8 border border-[#2a2f37]"
                style={{
                  background:
                    'linear-gradient(90deg, rgba(74,222,128,0.88) 0%, rgba(234,179,8,0.88) 52%, rgba(249,115,22,0.92) 100%)',
                }}
              />
              <span>50→33%</span>
            </span>

            <span
              className="inline-flex items-center gap-1 border border-[#ef4444]/55 bg-[#ef4444]/15 px-1.5 py-0.5 text-[9.5px] font-semibold text-[#fca5a5]"
              title="Cells with hit ratio below 33% are flagged with a red (!) mark to highlight severe thrashing or LRU stalls"
            >
              <span className="font-bold text-[#ef4444]">!</span>&lt;33% stall
            </span>

            <button
              type="button"
              onClick={handleForceRerun}
              className="border border-[#4ade80]/55 bg-[#4ade80]/12 px-2 py-0.5 font-semibold text-[#4ade80] hover:bg-[#4ade80]/25"
            >
              {isRunningAny ? 'RESTART' : 'RE-RUN'}
            </button>

            <button
              type="button"
              onClick={() => setMatrixCollapsed((v) => !v)}
              className="border border-[#262b32] bg-[#08090a] px-2 py-0.5 text-[10px] text-[#8c929b] hover:text-[#e2e2dc]"
              title={matrixCollapsed ? 'Expand benchmark matrix table' : 'Collapse benchmark matrix table'}
            >
              {matrixCollapsed ? '[+]' : '[-]'}
            </button>
          </div>
        </div>

        {/* Non-blocking async progress track while Web Worker streams rows */}
        {matrixProgress.running && (
          <div className="h-[2px] w-full bg-[#15191f]">
            <div
              className="h-full bg-[#4ade80] transition-all duration-150"
              style={{ width: `${Math.max(4, pctDone)}%` }}
            />
          </div>
        )}

        {!matrixCollapsed && (
          <>
            {/* Prominent Metric View Switcher Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#222730] bg-[#0b0e12] px-3 py-1.5 font-mono">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="text-[10px] font-bold uppercase tracking-wider text-[#8c929b]">
                  METRIC
                </span>
                <div className="flex divide-x divide-[#2f3742] border border-[#3e4856] bg-[#07090b] text-[11px] shadow-[0_0_0_1px_rgba(74,222,128,0.08)]">
                  {MATRIX_METRIC_TABS.map(([k, lbl, desc]) => {
                    const isActive = cellMetric === k;
                    return (
                      <button
                        key={k}
                        type="button"
                        onClick={() => handleSelectMetric(k)}
                        title={desc}
                        className={`relative overflow-hidden px-3 py-1 transition-all duration-200 ${
                          isActive
                            ? 'bg-[#4ade80]/22 font-bold text-[#dcfce7] shadow-[inset_0_0_0_1px_rgba(74,222,128,0.65)]'
                            : 'font-medium text-[#b5beca] hover:bg-[#161c24] hover:text-white'
                        }`}
                      >
                        <span>{lbl}</span>
                        {isActive && autoCycle && !matrixProgress.running && matrixRows.length > 0 && (
                          <span
                            key={`${k}-${cycleGen}`}
                            className="matrix-auto-bar pointer-events-none absolute right-0 bottom-0 left-0 h-[2px] bg-[#4ade80]"
                            style={{
                              animationPlayState: canAutoTick ? 'running' : 'paused',
                            }}
                          />
                        )}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={handleToggleAutoCycle}
                    title={
                      autoCycle
                        ? isMatrixHovered
                          ? 'Auto-cycle paused while pointer is over the matrix (click to disable)'
                          : 'Auto-cycling metric tabs every 5s (hover matrix to pause, click to toggle)'
                        : 'Auto-cycle off (click to cycle metric tabs every 5s)'
                    }
                    className={`px-2 py-1 text-[10px] font-semibold transition-colors ${
                      !autoCycle
                        ? 'text-[#666d78] hover:bg-[#141920] hover:text-[#b5beca]'
                        : isMatrixHovered
                          ? 'bg-[#f59e0b]/18 text-[#fcd34d]'
                          : 'bg-[#4ade80]/10 text-[#4ade80] hover:bg-[#4ade80]/18'
                    }`}
                  >
                    {!autoCycle ? 'auto:off' : isMatrixHovered ? '⏸ hold' : '⟳ 5s'}
                  </button>
                </div>
                <span className="hidden text-[10.5px] text-[#9ca3af] lg:inline">
                  {MATRIX_METRIC_TABS.find(([k]) => k === cellMetric)?.[2]}
                </span>
              </div>

              <div className="flex items-center gap-2 text-[10px] text-[#666d78]">
                <span className="hidden xl:inline">// click row or cell → Arena</span>
                <span>
                  shadow={enableShadowRefault ? '1' : '0'} · active:{' '}
                  <span className="font-semibold text-[#4ade80]">
                    {WORKLOAD_LIST.find((w) => w.id === activeWorkloadId)?.shortName}
                  </span>
                </span>
              </div>
            </div>

            <div className="panel-fade-in relative overflow-x-auto px-2.5 py-2">
            {/* Subtle phosphor gradient sweep overlay on metric page switch */}
            {metricFlipGen > 0 && (
              <div
                key={`sweep-${cellMetric}-${metricFlipGen}`}
                className="matrix-sweep-overlay pointer-events-none absolute inset-0 z-10"
                style={{
                  background:
                    'linear-gradient(90deg, transparent 0%, rgba(74, 222, 128, 0.09) 42%, rgba(56, 189, 248, 0.06) 58%, transparent 100%)',
                }}
              />
            )}

            <table className="w-full min-w-[960px] border-collapse font-mono text-xs tabular-nums">
              <thead>
                <tr className="border-b border-[#252a32] text-[10px] uppercase text-[#666d78]">
                  <th className="py-1 pr-3 text-left">WORKLOAD</th>
                  {ALL_ALGO_IDS.map((id) => (
                    <th
                      key={id}
                      onClick={() => onSelectAlgo(id)}
                      title={`Click to focus ${ALGO_META[id].name} in Arena below`}
                      className={`cursor-pointer whitespace-nowrap px-1.5 py-1 text-right font-bold transition-colors hover:bg-[#161a20] ${
                        focusedAlgo === id ? 'underline decoration-[#e2e2dc]/50 underline-offset-4' : ''
                      }`}
                      style={{ color: ALGO_META[id].color }}
                    >
                      {ALGO_META[id].shortName}
                    </th>
                  ))}
                  <th
                    className="whitespace-nowrap px-2 py-1 text-right text-[#4ade80]"
                    title={
                      cellMetric === 'cost'
                        ? 'Cost Score reduction of MGLRU-FG vs CLRU (scan×1 + rmap×10 + lru_lock×10; negative = cheaper)'
                        : cellMetric === 'lock'
                          ? 'lru_lock reduction of MGLRU-FG vs CLRU (negative = less contention = better)'
                          : 'Disk/Swap IO delta of MGLRU-FG vs Linux 7.4 Mainline MGLRU (negative = less IO = better)'
                    }
                  >
                    {cellMetric === 'cost'
                      ? 'COST Δ CLRU'
                      : cellMetric === 'lock'
                        ? 'LCK Δ CLRU'
                        : 'IO Δ BASE'}
                  </th>
                  <th
                    className="whitespace-nowrap py-1 pl-2 text-right text-[#38bdf8]"
                    title={
                      cellMetric === 'cost'
                        ? 'Cost Score reduction of MGLRU-FG vs Plain LRU (scan×1 + rmap×10 + lru_lock×10; negative = cheaper)'
                        : cellMetric === 'lock'
                          ? 'lru_lock reduction of MGLRU-FG vs Plain LRU (negative = less contention = better)'
                          : 'Effective throughput delta of MGLRU-FG vs Linux 7.4 Mainline MGLRU (50:1 miss/hit latency)'
                    }
                  >
                    {cellMetric === 'cost'
                      ? 'COST Δ LRU'
                      : cellMetric === 'lock'
                        ? 'LCK Δ LRU'
                        : 'IOPS BASE'}
                  </th>
                </tr>
              </thead>
              <tbody
                key={metricFlipGen > 0 ? `body-${cellMetric}-${metricFlipGen}` : 'body-init'}
                className={metricFlipGen > 0 ? 'matrix-metric-reveal' : undefined}
              >
                {WORKLOAD_LIST.map((wl) => {
                  const row = rowsById.get(wl.id);
                  const isActiveRow = wl.id === activeWorkloadId;
                  if (!row) {
                    return (
                      <tr
                        key={wl.id}
                        onClick={() => onSelectWorkload(wl.id)}
                        className={`cursor-pointer border-b border-[#181b20] transition-colors hover:bg-[#14181d] ${
                          isActiveRow ? 'bg-[#0f1811] opacity-100' : 'opacity-65'
                        }`}
                      >
                        <td className="py-1 pr-3">
                          <div className="flex items-center gap-2">
                            <span
                              className={`text-[10px] ${
                                isActiveRow ? 'font-bold text-[#4ade80]' : 'text-[#f59e0b]'
                              }`}
                            >
                              {isActiveRow ? '▶' : '·'}
                            </span>
                            <div>
                              <div
                                className={`font-semibold ${
                                  isActiveRow ? 'text-[#4ade80]' : 'text-[#9ca3af]'
                                }`}
                              >
                                {wl.shortName}
                              </div>
                              <div className="text-[9px] text-[#5e6570]">{wl.category}</div>
                            </div>
                          </div>
                        </td>
                        {ALL_ALGO_IDS.map((id) => (
                          <td key={id} className="px-1 py-0.5 text-right">
                            <div className="border border-[#1a1e24] bg-[#0c0e11] px-2 py-0.5 text-[10px] text-[#454b54]">
                              --.-%
                            </div>
                          </td>
                        ))}
                        <td className="px-2 py-1 text-right text-[10px] text-[#454b54]">...</td>
                        <td className="py-1 pl-2 text-right text-[10px] text-[#454b54]">...</td>
                      </tr>
                    );
                  }
                  return (
                    <MatrixTableRow
                      key={row.workloadId}
                      row={row}
                      cellMetric={cellMetric}
                      isActiveRow={isActiveRow}
                      focusedAlgo={focusedAlgo}
                      onSelectRow={() => onSelectWorkload(row.workloadId)}
                      onSelectCell={(algoId) => onSelectWorkload(row.workloadId, algoId)}
                    />
                  );
                })}
              </tbody>
            </table>
          </div>
          </>
        )}
      </div>

      {/* MIDDLE: Live Arena (TransportDeck + Physical RAM Map + Ranked Tabs + AlgoCard) */}
      {children}

      {/* Bottom Dual Sweep Charts */}
      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        <div className="k-panel">
          <div className="k-panel-bar flex items-center justify-between px-3 py-1.5 font-mono text-[11px]">
            <span className="font-bold text-[#e2e2dc]">
              <span className="text-[#4ade80]">[SWEEP]</span> ZIPF READ SKEW (θ = 0.70 -&gt; 1.45)
            </span>
            <span className="text-[10px] text-[#666d78]">
              2.5× RAM steady-state (with ramp_time)
            </span>
          </div>
          <div className="p-3">
            {zipfPoints.length < 2 ? (
              <div className="k-inset flex h-[230px] items-center justify-center font-mono text-[11px] text-[#666d78]">
                {matrixProgress.running
                  ? `streaming Zipf sweep in background worker (${zipfPoints.length}/${ZIPF_THETAS.length})...`
                  : 'no Zipf data'}
              </div>
            ) : (
              <SweepLineChart
                points={zipfPoints.map((p) => ({ x: p.theta, hitRates: p.hitRates }))}
                xLabel="zipf skew θ (higher = hotter head)"
                formatX={(v) => `θ=${v.toFixed(2)}`}
              />
            )}
          </div>
        </div>

        <div className="k-panel">
          <div className="k-panel-bar flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 font-mono text-[11px]">
            <div className="flex items-center gap-2">
              <span className="font-bold text-[#e2e2dc]">
                <span className="text-[#38bdf8]">[MRC]</span> HIT RATE vs CACHE RAM (C)
              </span>
              {mrcProgress.running && (
                <span className="text-[9.5px] text-[#f59e0b] tabular-nums">
                  worker {mrcProgress.completed}/{mrcProgress.total}...
                </span>
              )}
            </div>
            <select
              value={mrcWorkload}
              onChange={(e) => setMrcWorkload(e.target.value as WorkloadId)}
              className="border border-[#262b32] bg-[#08090a] px-2 py-0.5 text-[10px] text-[#38bdf8] outline-none"
            >
              {WORKLOAD_LIST.map((w) => (
                <option key={w.id} value={w.id} className="bg-[#0c0e10]">
                  {w.shortName}
                </option>
              ))}
            </select>
          </div>
          <div className="p-3">
            {mrcPoints.length < 2 ? (
              <div className="k-inset flex h-[230px] items-center justify-center font-mono text-[11px] text-[#666d78]">
                {mrcProgress.running
                  ? `computing Miss Ratio Curve in background worker (${mrcProgress.completed}/${mrcProgress.total})...`
                  : 'no MRC data'}
              </div>
            ) : (
              <SweepLineChart
                points={mrcPoints.map((p) => ({ x: p.capacity, hitRates: p.hitRates }))}
                xLabel="cache capacity C (pages)"
                formatX={(v) => `${v}p`}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

const STALL_RED_THRESHOLD = 0.33;
const CAUTION_YELLOW_THRESHOLD = 0.5;

interface MatrixCellVisual {
  bgColor: string;
  borderColor: string;
  textColor: string;
  showRedMark: boolean;
}

/**
 * Continuous perceptual heatmap for Benchmark Matrix cells:
 * - Hit-rate metrics:
 *   - >= 50%: emerald green (142°), faded by exponential gap from row leader so rank gaps stand out
 *   - 33%..50%: gradual green -> yellow (56° @ ~42%) -> amber-orange (16° @ 33%) transition
 *   - < 33%: red (!) stall mark + left crimson stripe, deepening smoothly from 14° down to 0° at 0%
 * - Lower-is-better metrics (cost, lock/op): emerald green intensity scaled by inverse ratio to row minimum.
 */
function computeMatrixCellVisual(
  hitRate: number,
  bestVal: number,
  isWinner: boolean,
  isLowerBetter: boolean,
  lowerBetterIntensity: number
): MatrixCellVisual {
  if (isLowerBetter) {
    const alpha = lowerBetterIntensity < 0.04 ? 0 : 0.008 + lowerBetterIntensity * 0.222;
    return {
      bgColor: `rgba(74, 222, 128, ${alpha.toFixed(3)})`,
      borderColor: isWinner ? 'rgba(74, 222, 128, 0.65)' : 'transparent',
      textColor: isWinner
        ? '#86efac'
        : lowerBetterIntensity >= 0.55
          ? '#e2e2dc'
          : lowerBetterIntensity >= 0.22
            ? '#adb4be'
            : '#737a85',
      showRedMark: false,
    };
  }

  // Row-relative proximity to leader (4.5pp e-folding)
  const rel = Math.exp(-Math.max(0, bestVal - hitRate) / 0.045);

  if (hitRate >= CAUTION_YELLOW_THRESHOLD) {
    const absFloor = Math.min(1, Math.max(0, (hitRate - CAUTION_YELLOW_THRESHOLD) / 0.45)) * 0.16;
    const strength = Math.max(rel, absFloor);
    const alpha = strength < 0.04 ? 0 : 0.012 + strength * 0.228;
    return {
      bgColor: `hsla(142, 71%, 58%, ${alpha.toFixed(3)})`,
      borderColor: isWinner ? 'rgba(74, 222, 128, 0.65)' : 'transparent',
      textColor: isWinner
        ? '#86efac'
        : strength >= 0.55
          ? '#e2e2dc'
          : strength >= 0.22
            ? '#b4bcc6'
            : '#7a818c',
      showRedMark: false,
    };
  }

  if (hitRate >= STALL_RED_THRESHOLD) {
    // Gradual transition: t=0 at 50% (emerald 142°) -> yellow (56° at t=0.45) -> orange-red (16° at 33%)
    const t = Math.min(
      1,
      Math.max(0, (CAUTION_YELLOW_THRESHOLD - hitRate) / (CAUTION_YELLOW_THRESHOLD - STALL_RED_THRESHOLD))
    );
    const hue =
      t <= 0.45 ? 142 - (t / 0.45) * 86 : 56 - ((t - 0.45) / 0.55) * 40;
    const sat = 72 + t * 14;
    const light = 57 - t * 3;
    const warnAlpha = 0.03 + Math.pow(t, 1.15) * 0.145;
    const leaderBoost = (0.012 + rel * 0.228) * (1 - t * 0.42);
    const alpha = Math.max(warnAlpha, leaderBoost);
    const borderAlpha = isWinner
      ? 0.65
      : t >= 0.55
        ? 0.14 + ((t - 0.55) / 0.45) * 0.34
        : 0;
    const textSat = Math.round(Math.max(rel * 35, 16 + t * 74));
    const textLight = Math.round(62 + Math.max(rel * 16, t * 14));

    return {
      bgColor: `hsla(${hue.toFixed(1)}, ${sat.toFixed(0)}%, ${light.toFixed(0)}%, ${alpha.toFixed(3)})`,
      borderColor:
        borderAlpha > 0
          ? `hsla(${hue.toFixed(1)}, ${sat.toFixed(0)}%, ${isWinner ? 58 : 54}%, ${borderAlpha.toFixed(3)})`
          : 'transparent',
      textColor: isWinner
        ? `hsl(${hue.toFixed(1)}, 88%, 78%)`
        : `hsl(${hue.toFixed(1)}, ${textSat}%, ${textLight}%)`,
      showRedMark: false,
    };
  }

  // < 33%: Red (!) stall zone, deepening smoothly from orange-red (14°) to crimson (0°)
  const stallT = Math.min(1, Math.max(0, (STALL_RED_THRESHOLD - hitRate) / STALL_RED_THRESHOLD));
  const hue = 14 * (1 - stallT);
  const alpha = 0.175 + stallT * 0.165;
  const borderAlpha = 0.55 + stallT * 0.28;
  return {
    bgColor: `hsla(${hue.toFixed(1)}, 85%, 56%, ${alpha.toFixed(3)})`,
    borderColor: isWinner
      ? 'rgba(245, 158, 11, 0.8)'
      : `hsla(${hue.toFixed(1)}, 84%, 56%, ${borderAlpha.toFixed(3)})`,
    textColor: isWinner ? '#fde68a' : stallT > 0.5 ? '#fecaca' : '#fca5a5',
    showRedMark: true,
  };
}

function MatrixTableRow({
  row,
  cellMetric,
  isActiveRow,
  focusedAlgo,
  onSelectRow,
  onSelectCell,
}: {
  row: BenchmarkRow;
  cellMetric: 'hitRate' | 'io' | 'iops' | 'cost' | 'lock';
  isActiveRow: boolean;
  focusedAlgo: AlgoId;
  onSelectRow: () => void;
  onSelectCell: (algoId: AlgoId) => void;
}) {
  const wl = WORKLOAD_LIST.find((w) => w.id === row.workloadId)!;
  const isLowerBetter = cellMetric === 'lock' || cellMetric === 'cost';
  const scoreFor = (id: AlgoId) =>
    cellMetric === 'cost'
      ? -row.costPerOp[id]
      : cellMetric === 'lock'
        ? -row.lockRates[id]
        : row.hitRates[id];
  const bestVal = Math.max(...ALL_ALGO_IDS.map(scoreFor));
  const bestPositiveCost = isLowerBetter
    ? Math.max(
        0.001,
        Math.min(
          ...ALL_ALGO_IDS.map((id) =>
            cellMetric === 'cost' ? row.costPerOp[id] : row.lockRates[id]
          )
        )
      )
    : 0;

  const ioDeltaPct =
    row.missRates.mglru_base > 0
      ? ((row.missRates.mglru_fg - row.missRates.mglru_base) / row.missRates.mglru_base) * 100
      : 0;
  const iopsDeltaPct =
    row.effectiveIops.mglru_base > 0
      ? ((row.effectiveIops.mglru_fg - row.effectiveIops.mglru_base) /
          row.effectiveIops.mglru_base) *
        100
      : 0;
  const lockDeltaClru =
    cellMetric === 'cost'
      ? row.costPerOp.clru > 0
        ? ((row.costPerOp.mglru_fg - row.costPerOp.clru) / row.costPerOp.clru) * 100
        : 0
      : row.lockRates.clru > 0
        ? ((row.lockRates.mglru_fg - row.lockRates.clru) / row.lockRates.clru) * 100
        : 0;
  const lockDeltaLru =
    cellMetric === 'cost'
      ? row.costPerOp.plain_lru > 0
        ? ((row.costPerOp.mglru_fg - row.costPerOp.plain_lru) / row.costPerOp.plain_lru) * 100
        : 0
      : row.lockRates.plain_lru > 0
        ? ((row.lockRates.mglru_fg - row.lockRates.plain_lru) / row.lockRates.plain_lru) * 100
        : 0;

  return (
    <tr
      onClick={onSelectRow}
      className={`group cursor-pointer border-b border-[#181b20] transition-colors ${
        isActiveRow
          ? 'bg-[#101913] hover:bg-[#132017]'
          : 'hover:bg-[#14181d]'
      }`}
    >
      <td
        className={`py-1 pr-3 ${isActiveRow ? 'border-l-2 border-l-[#4ade80] pl-1.5' : 'pl-0.5'}`}
        title={`${wl.name}\nPattern: ${wl.pattern}\n${wl.summary}`}
      >
        <div className="flex items-center gap-1.5">
          <span
            className={`text-[10px] ${
              isActiveRow ? 'font-bold text-[#4ade80]' : 'text-[#525862] group-hover:text-[#4ade80]'
            }`}
          >
            {isActiveRow ? '▶' : '▸'}
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span
                className={`font-semibold ${
                  isActiveRow ? 'text-[#86efac]' : 'text-[#dcdcd6] group-hover:text-white'
                }`}
              >
                {wl.shortName}
              </span>
              <span
                className={`border px-1 py-0 text-[8.5px] uppercase leading-tight ${
                  wl.category === 'Ideal Model'
                    ? 'border-[#38bdf8]/40 bg-[#0b151e] text-[#7dd3fc]'
                    : wl.category === 'Real-World Model'
                      ? 'border-[#f59e0b]/35 bg-[#171209] text-[#fcd34d]'
                      : wl.category === 'Adversarial'
                        ? 'border-[#ef4444]/40 bg-[#1a0d0f] text-[#fca5a5]'
                        : 'border-[#2b3038] bg-[#0d0f12] text-[#8c929b]'
                }`}
              >
                {wl.category === 'Real-World Model'
                  ? 'synth-app'
                  : wl.category === 'Ideal Model'
                    ? 'ideal'
                    : wl.category === 'Kernel Benchmark'
                      ? 'kbench'
                      : 'adv'}
              </span>
            </div>
            <div className="max-w-[235px] truncate text-[9px] text-[#666d78]" title={wl.pattern}>
              {wl.pattern}
            </div>
          </div>
        </div>
      </td>

      {ALL_ALGO_IDS.map((id) => {
        const val = scoreFor(id);
        const isWinner = val >= bestVal - 0.0015;
        const isFocusedCell = isActiveRow && focusedAlgo === id;
        const hitRate = row.hitRates[id];
        const lowerBetterIntensity = isLowerBetter
          ? Math.pow(
              Math.min(
                1,
                bestPositiveCost /
                  Math.max(
                    0.001,
                    cellMetric === 'cost' ? row.costPerOp[id] : row.lockRates[id]
                  )
              ),
              2.4
            )
          : 0;
        const cellVisual = computeMatrixCellVisual(
          hitRate,
          bestVal,
          isWinner,
          isLowerBetter,
          lowerBetterIntensity
        );
        const isStall = hitRate < STALL_RED_THRESHOLD;
        const isDegraded = !isStall && hitRate < CAUTION_YELLOW_THRESHOLD;
        const display =
          cellMetric === 'hitRate'
            ? `${(hitRate * 100).toFixed(1)}%`
            : cellMetric === 'io'
              ? `${(row.missRates[id] * 100).toFixed(1)}%`
              : cellMetric === 'iops'
                ? `${row.effectiveIops[id]}`
                : cellMetric === 'cost'
                  ? `${row.costScores[id]}`
                  : `${row.lockRates[id].toFixed(2)}`;
        const statusNote = isStall
          ? ' — LOW HIT (<33%): severe thrashing / LRU stall'
          : isDegraded
            ? ' — DEGRADED (33–50%): elevated miss rate'
            : '';
        const cellTitle =
          cellMetric === 'cost'
            ? `${ALGO_META[id].name}: total cost=${row.costScores[id]} (${row.costPerOp[id].toFixed(1)}/op) | scan×1 + rmap×10 + lru_lock×10${isStall ? ` | LOW HIT (${(hitRate * 100).toFixed(1)}%)` : ''} — click to inspect below`
            : cellMetric === 'lock'
              ? `${ALGO_META[id].name}: ${row.lockAcquires[id]} lru_lock (${row.lockRates[id].toFixed(2)}/op), ${row.hitLockAcquires[id]} hot-path hit locks${isStall ? ` | LOW HIT (${(hitRate * 100).toFixed(1)}%)` : ''} — click to inspect below`
              : `${ALGO_META[id].name}: ${(hitRate * 100).toFixed(1)}% hit, ${(row.missRates[id] * 100).toFixed(1)}% miss/IO, ${row.effectiveIops[id]} est. IOPS${statusNote} — click to inspect below`;

        return (
          <td
            key={id}
            onClick={(e) => {
              e.stopPropagation();
              onSelectCell(id);
            }}
            className="px-1 py-0.5 text-right"
          >
            <div
              className={`border px-2 py-0.5 transition-[background-color,border-color,color,box-shadow] duration-300 ease-out hover:ring-1 hover:ring-[#e2e2dc]/45 ${
                isFocusedCell ? 'ring-1 ring-[#e2e2dc]/75' : ''
              } ${
                cellVisual.showRedMark
                  ? isWinner
                    ? 'border-l-2 border-l-[#ef4444] font-bold'
                    : 'border-l-2 border-l-[#ef4444] font-semibold'
                  : isWinner
                    ? 'font-bold'
                    : ''
              }`}
              style={{
                backgroundColor: cellVisual.bgColor,
                borderTopColor: cellVisual.borderColor,
                borderRightColor: cellVisual.borderColor,
                borderBottomColor: cellVisual.borderColor,
                borderLeftColor: cellVisual.showRedMark ? '#ef4444' : cellVisual.borderColor,
                color: cellVisual.textColor,
              }}
              title={cellTitle}
            >
              {cellVisual.showRedMark ? (
                <span className="inline-flex w-full items-center justify-between gap-1">
                  <span className="text-[10px] font-bold leading-none text-[#ef4444]">!</span>
                  <span>{display}</span>
                </span>
              ) : (
                display
              )}
            </div>
          </td>
        );
      })}

      {isLowerBetter ? (
        <>
          <td
            className={`px-2 py-1.5 text-right font-bold ${
              lockDeltaClru < -1
                ? 'text-[#4ade80]'
                : lockDeltaClru > 1
                  ? 'text-[#ef4444]'
                  : 'text-[#666d78]'
            }`}
          >
            {lockDeltaClru >= 0 ? '+' : ''}
            {lockDeltaClru.toFixed(1)}%
          </td>
          <td
            className={`py-1.5 pl-2 text-right font-bold ${
              lockDeltaLru < -1
                ? 'text-[#38bdf8]'
                : lockDeltaLru > 1
                  ? 'text-[#ef4444]'
                  : 'text-[#666d78]'
            }`}
          >
            {lockDeltaLru >= 0 ? '+' : ''}
            {lockDeltaLru.toFixed(1)}%
          </td>
        </>
      ) : (
        <>
          <td
            className={`px-2 py-1.5 text-right font-bold ${
              ioDeltaPct < -1
                ? 'text-[#4ade80]'
                : ioDeltaPct > 1
                  ? 'text-[#ef4444]'
                  : 'text-[#666d78]'
            }`}
          >
            {ioDeltaPct >= 0 ? '+' : ''}
            {ioDeltaPct.toFixed(1)}%
          </td>

          <td
            className={`py-1.5 pl-2 text-right font-bold ${
              iopsDeltaPct > 1
                ? 'text-[#38bdf8]'
                : iopsDeltaPct < -1
                  ? 'text-[#ef4444]'
                  : 'text-[#666d78]'
            }`}
          >
            {iopsDeltaPct >= 0 ? '+' : ''}
            {iopsDeltaPct > 200 ? `${Math.round(iopsDeltaPct)}%` : `${iopsDeltaPct.toFixed(1)}%`}
          </td>
        </>
      )}
    </tr>
  );
}

function SweepLineChart({
  points,
  xLabel,
  formatX,
}: {
  points: Array<{ x: number; hitRates: Record<AlgoId, number> }>;
  xLabel: string;
  formatX: (v: number) => string;
}) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const shownAlgos: AlgoId[] = [
    'mglru_fg_rd',
    'mglru_fg',
    'mglru_base',
    'clru',
    'arc',
    'sieve',
    'lfu',
    'plain_lru',
  ];

  useEffect(() => {
    const svgEl = svgRef.current;
    if (!svgEl || points.length === 0) return;

    const width = 560;
    const height = 240;
    const margin = { top: 16, right: 18, bottom: 36, left: 44 };
    const innerW = width - margin.left - margin.right;
    const innerH = height - margin.top - margin.bottom;

    const svg = d3.select(svgEl);
    svg.selectAll('*').remove();

    const g = svg
      .append('g')
      .attr('transform', `translate(${margin.left},${margin.top})`);

    const xExt = d3.extent(points, (d) => d.x) as [number, number];
    const x = d3.scaleLinear().domain(xExt).range([0, innerW]);
    const y = d3.scaleLinear().domain([0, 100]).range([innerH, 0]);

    g.append('rect')
      .attr('width', innerW)
      .attr('height', innerH)
      .attr('fill', 'none')
      .attr('stroke', '#242930');

    for (const tick of [0, 25, 50, 75, 100]) {
      g.append('line')
        .attr('x1', 0)
        .attr('x2', innerW)
        .attr('y1', y(tick))
        .attr('y2', y(tick))
        .attr('stroke', '#171b21');
      g.append('text')
        .attr('x', -7)
        .attr('y', y(tick) + 3)
        .attr('text-anchor', 'end')
        .attr('fill', '#666d78')
        .attr('font-family', 'IBM Plex Mono, monospace')
        .attr('font-size', 9)
        .text(`${tick}%`);
    }

    for (const pt of points) {
      g.append('line')
        .attr('x1', x(pt.x))
        .attr('x2', x(pt.x))
        .attr('y1', 0)
        .attr('y2', innerH)
        .attr('stroke', '#13161b');
      g.append('text')
        .attr('x', x(pt.x))
        .attr('y', innerH + 15)
        .attr('text-anchor', 'middle')
        .attr('fill', '#8c929b')
        .attr('font-family', 'IBM Plex Mono, monospace')
        .attr('font-size', 9)
        .text(formatX(pt.x));
    }

    svg
      .append('text')
      .attr('x', margin.left + innerW / 2)
      .attr('y', height - 4)
      .attr('text-anchor', 'middle')
      .attr('fill', '#666d78')
      .attr('font-family', 'IBM Plex Mono, monospace')
      .attr('font-size', 9)
      .text(xLabel);

    const ordered = [...shownAlgos].sort((a, b) => {
      const rank = (x: AlgoId) => (x === 'mglru_fg_rd' ? 2 : x === 'mglru_fg' ? 1 : 0);
      return rank(a) - rank(b);
    });

    for (const id of ordered) {
      const meta = ALGO_META[id];
      const isHighlight = id === 'mglru_fg' || id === 'mglru_fg_rd';
      const lineGen = d3
        .line<{ x: number; hitRates: Record<AlgoId, number> }>()
        .x((d) => x(d.x))
        .y((d) => y(d.hitRates[id] * 100))
        .curve(d3.curveMonotoneX);

      g.append('path')
        .datum(points)
        .attr('fill', 'none')
        .attr('stroke', meta.color)
        .attr('stroke-width', isHighlight ? 2.3 : 1.5)
        .attr('stroke-opacity', isHighlight ? 1 : 0.8)
        .attr('d', lineGen);

      for (const pt of points) {
        g.append('rect')
          .attr('x', x(pt.x) - (isHighlight ? 3 : 2))
          .attr('y', y(pt.hitRates[id] * 100) - (isHighlight ? 3 : 2))
          .attr('width', isHighlight ? 6 : 4)
          .attr('height', isHighlight ? 6 : 4)
          .attr('fill', meta.color);
      }
    }
  }, [points, xLabel, formatX]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2.5 font-mono text-[9.5px]">
        {shownAlgos.map((id) => (
          <span key={id} className="flex items-center gap-1 text-[#b8bec8]">
            <span
              className="inline-block h-2 w-2"
              style={{ backgroundColor: ALGO_META[id].color }}
            />
            {ALGO_META[id].shortName}
          </span>
        ))}
      </div>
      <div className="k-inset p-1">
        <svg ref={svgRef} viewBox="0 0 560 240" className="h-[230px] w-full select-none" />
      </div>
    </div>
  );
}
