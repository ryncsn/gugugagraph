import { useEffect, useMemo, useRef, useState } from 'react';
import * as d3 from 'd3';
import { ALGO_META, ALL_ALGO_IDS } from '../engine/algorithms';
import type { SimulatorSnapshot } from '../engine/simulator';
import type { AlgoId, TelemetryPoint } from '../engine/types';

interface TelemetryLabViewProps {
  snapshot: SimulatorSnapshot;
}

function summarizeSeries(values: number[]) {
  if (values.length === 0) {
    return { min: 0, med: 0, max: 0, span: 0, stdev: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  const med = sorted[Math.floor(sorted.length / 2)];
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const stdev = Math.sqrt(
    values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length
  );
  return { min, med, max, span: max - min, stdev };
}

export function TelemetryLabView({ snapshot }: TelemetryLabViewProps) {
  const [metricMode, setMetricMode] = useState<'hitRate' | 'rolling' | 'costPerOp' | 'lockRate'>('hitRate');
  const [vmstatMode, setVmstatMode] = useState<'reclaim' | 'cost'>('cost');
  const [enabledAlgos, setEnabledAlgos] = useState<AlgoId[]>([
    'mglru_fg_rd',
    'mglru_fg',
    'mglru_base',
    'clru',
    'arc',
    'sieve',
    'lfu',
    'plain_lru',
  ]);
  const [hoverStep, setHoverStep] = useState<number | null>(null);

  const toggleAlgo = (id: AlgoId) => {
    setEnabledAlgos((prev) =>
      prev.includes(id)
        ? prev.length > 1
          ? prev.filter((x) => x !== id)
          : prev
        : [...prev, id]
    );
  };

  const stabilityStats = useMemo(() => {
    const steady = snapshot.telemetry.filter((p) => p.evictions.mglru_fg > 0);
    const pts = steady.length >= 4 ? steady : snapshot.telemetry;
    const ids: AlgoId[] = ['clru', 'mglru_base', 'mglru_fg', 'mglru_fg_rd'];
    return ids.map((id) => ({
      id,
      meta: ALGO_META[id],
      stats: summarizeSeries(pts.map((p) => p.activeRatios[id] * 100)),
    }));
  }, [snapshot.telemetry]);

  const hoveredPoint = useMemo(() => {
    if (hoverStep === null || snapshot.telemetry.length === 0) return null;
    let closest = snapshot.telemetry[0];
    let bestDiff = Math.abs(closest.step - hoverStep);
    for (const p of snapshot.telemetry) {
      const diff = Math.abs(p.step - hoverStep);
      if (diff < bestDiff) {
        bestDiff = diff;
        closest = p;
      }
    }
    return closest;
  }, [hoverStep, snapshot.telemetry]);

  return (
    <div className="flex flex-col gap-3">
      {/* Chart 1: Hit-Rate Oscilloscope */}
      <div className="k-panel">
        <div className="k-panel-bar flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 font-mono text-[11px]">
          <div className="flex items-center gap-2">
            <span className="font-bold text-[#4ade80]">[CH1]</span>
            <span className="font-semibold uppercase text-[#e2e2dc]">
              {metricMode === 'costPerOp'
                ? 'MM COST SCORE OSCILLOSCOPE'
                : metricMode === 'lockRate'
                  ? 'LRU_LOCK CONTENTION OSCILLOSCOPE'
                  : 'HIT-RATE OSCILLOSCOPE'}
            </span>
            <span className="hidden text-[10px] text-[#666d78] sm:inline">
              {metricMode === 'costPerOp'
                ? '// scan×1 + rmap×10 + lru_lock×10 per op (lower = cheaper & more scalable)'
                : metricMode === 'lockRate'
                  ? '// lruvec->lru_lock acquires per op (lower = better multi-core scaling)'
                  : '// green vertical markers = inc_max_seq() aging ticks'}
            </span>
          </div>

          <div className="flex divide-x divide-[#262b32] border border-[#262b32] bg-[#08090a] text-[10px]">
            <button
              type="button"
              onClick={() => setMetricMode('hitRate')}
              className={`px-2 py-0.5 ${
                metricMode === 'hitRate'
                  ? 'bg-[#4ade80]/15 font-bold text-[#4ade80]'
                  : 'text-[#7a818c]'
              }`}
            >
              cumulative
            </button>
            <button
              type="button"
              onClick={() => setMetricMode('rolling')}
              className={`px-2 py-0.5 ${
                metricMode === 'rolling'
                  ? 'bg-[#38bdf8]/15 font-bold text-[#38bdf8]'
                  : 'text-[#7a818c]'
              }`}
            >
              rolling-64
            </button>
            <button
              type="button"
              onClick={() => setMetricMode('costPerOp')}
              className={`px-2 py-0.5 ${
                metricMode === 'costPerOp'
                  ? 'bg-[#c084fc]/15 font-bold text-[#d8b4fe]'
                  : 'text-[#7a818c]'
              }`}
            >
              cost/op
            </button>
            <button
              type="button"
              onClick={() => setMetricMode('lockRate')}
              className={`px-2 py-0.5 ${
                metricMode === 'lockRate'
                  ? 'bg-[#f59e0b]/15 font-bold text-[#fbbf24]'
                  : 'text-[#7a818c]'
              }`}
            >
              lru_lock/op
            </button>
          </div>
        </div>

        <div className="p-3">
          {/* Trace Channel Toggles */}
          <div className="mb-2 flex flex-wrap items-center gap-1 font-mono text-[10px] tabular-nums">
            {ALL_ALGO_IDS.map((id) => {
              const meta = ALGO_META[id];
              const active = enabledAlgos.includes(id);
              const pt = hoveredPoint ?? snapshot.telemetry[snapshot.telemetry.length - 1];
              const displayVal = !pt
                ? metricMode === 'costPerOp'
                  ? '0.0'
                  : metricMode === 'lockRate'
                    ? '0.00'
                    : '0.0%'
                : metricMode === 'costPerOp'
                  ? `${pt.costPerOp[id].toFixed(1)}`
                  : metricMode === 'lockRate'
                    ? `${pt.lockRates[id].toFixed(2)}`
                    : `${((metricMode === 'hitRate' ? pt.hitRates[id] : pt.rollingHitRates[id]) * 100).toFixed(1)}%`;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => toggleAlgo(id)}
                  className={`flex items-center gap-1.5 border px-2 py-0.5 transition-colors ${
                    active
                      ? 'border-[#303640] bg-[#13161b] text-[#e2e2dc]'
                      : 'border-[#1d2127] bg-[#0a0b0d] text-[#7a818c] opacity-65 hover:opacity-100'
                  }`}
                >
                  <span
                    className="inline-block h-2 w-2"
                    style={{ backgroundColor: meta.color }}
                  />
                  <span>{meta.shortName}</span>
                  <span className="font-bold" style={{ color: meta.color }}>
                    {displayVal}
                  </span>
                </button>
              );
            })}
            {hoveredPoint && (
              <span className="ml-auto text-[#4ade80]">
                @op={hoveredPoint.step}
                {hoveredPoint.phaseLabel ? ` :: ${hoveredPoint.phaseLabel}` : ''}
              </span>
            )}
          </div>

          <HitRateSvgChart
            telemetry={snapshot.telemetry}
            enabledAlgos={enabledAlgos}
            metricMode={metricMode}
            onHoverStep={setHoverStep}
          />
        </div>
      </div>

      {/* Row 2: Active Stability (K8s Bug) + Reclaim Counters */}
      <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
        <div className="k-panel flex flex-col xl:col-span-7">
          <div className="k-panel-bar flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 font-mono text-[11px]">
            <div className="flex items-center gap-2">
              <span className="font-bold text-[#f59e0b]">[CH2]</span>
              <span className="font-semibold uppercase text-[#e2e2dc]">
                NR_ACTIVE_% STABILITY (/proc/vmstat)
              </span>
            </div>
            <span className="border border-[#f59e0b]/45 bg-[#1b150a] px-1.5 py-0 text-[9.5px] text-[#f59e0b]">
              k8s#127844 / commit b8cb1ef9
            </span>
          </div>

          <div className="flex flex-col gap-2.5 p-3">
            <p className="font-prose text-xs text-[#9ca3af]">
              Linux 7.4 Mainline MGLRU reports the top two generations as{' '}
              <code className="text-[#38bdf8]">Active</code> — leaving FD caches near 0% and
              dropping in cliffs on every aging cycle. MGLRU-FG tracks per-folio{' '}
              <code className="text-[#4ade80]">refs &gt;= 3</code>, matching CLRU stability.
            </p>

            <ActiveStabilitySvgChart telemetry={snapshot.telemetry} />

            {/* LKML cover-letter style ASCII telemetry table */}
            <div className="k-inset overflow-x-auto p-2 font-mono text-[10px] tabular-nums">
              <table className="w-full text-left">
                <thead>
                  <tr className="border-b border-[#22262d] text-[#666d78]">
                    <th className="py-1 pr-3">ALGO</th>
                    <th className="py-1 pr-3">MIN / MED / MAX %</th>
                    <th className="py-1 pr-3">SPAN</th>
                    <th className="py-1 pr-3">STDEV</th>
                    <th className="py-1">DIAGNOSIS</th>
                  </tr>
                </thead>
                <tbody>
                  {stabilityStats.map(({ id, meta, stats }) => (
                    <tr key={id} className="border-b border-[#14171c] last:border-b-0">
                      <td className="py-1 pr-3 font-bold" style={{ color: meta.color }}>
                        {meta.shortName}
                      </td>
                      <td className="py-1 pr-3 text-[#dcdcd6]">
                        {stats.min.toFixed(1)} / {stats.med.toFixed(1)} / {stats.max.toFixed(1)}
                      </td>
                      <td className="py-1 pr-3 text-[#b8bec8]">{stats.span.toFixed(1)}</td>
                      <td className="py-1 pr-3 text-[#b8bec8]">{stats.stdev.toFixed(1)}</td>
                      <td className="py-1 text-[#848a94]">
                        {id === 'clru'
                          ? 'reference baseline'
                          : id === 'mglru_base'
                            ? stats.med < 5
                              ? 'under-reported (~0% FD)'
                              : stats.stdev > 10
                                ? 'jumpy gen-window cliffs'
                                : 'gen-window coupled'
                            : 'per-folio refs>=3 (stable)'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <div className="k-panel flex flex-col xl:col-span-5">
          <div className="k-panel-bar flex items-center justify-between gap-2 px-3 py-1.5 font-mono text-[11px]">
            <span className="font-semibold uppercase text-[#e2e2dc]">
              <span className="text-[#38bdf8]">[PERF]</span>{' '}
              {vmstatMode === 'reclaim'
                ? 'EVICT / PGSCAN / PGREFILL'
                : 'MM COST SCORE (1/10/10)'}
            </span>
            <div className="flex divide-x divide-[#262b32] border border-[#262b32] bg-[#08090a] text-[9.5px]">
              <button
                type="button"
                onClick={() => setVmstatMode('cost')}
                className={`px-2 py-0.5 ${
                  vmstatMode === 'cost'
                    ? 'bg-[#f59e0b]/15 font-bold text-[#fbbf24]'
                    : 'text-[#7a818c]'
                }`}
              >
                cost score
              </button>
              <button
                type="button"
                onClick={() => setVmstatMode('reclaim')}
                className={`px-2 py-0.5 ${
                  vmstatMode === 'reclaim'
                    ? 'bg-[#38bdf8]/15 font-bold text-[#38bdf8]'
                    : 'text-[#7a818c]'
                }`}
              >
                reclaim
              </button>
            </div>
          </div>
          <div className="flex flex-1 flex-col justify-between gap-1.5 p-3">
            {vmstatMode === 'reclaim' ? (
              <ReclaimBars snapshot={snapshot} />
            ) : (
              <CostScoreBars snapshot={snapshot} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* =========================== D3 HIT RATE OSCILLOSCOPE =========================== */

function HitRateSvgChart({
  telemetry,
  enabledAlgos,
  metricMode,
  onHoverStep,
}: {
  telemetry: TelemetryPoint[];
  enabledAlgos: AlgoId[];
  metricMode: 'hitRate' | 'rolling' | 'costPerOp' | 'lockRate';
  onHoverStep: (step: number | null) => void;
}) {
  const svgRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    const svgEl = svgRef.current;
    if (!svgEl) return;

    const width = 1040;
    const height = 270;
    const margin = { top: 14, right: 20, bottom: 30, left: 46 };
    const innerW = width - margin.left - margin.right;
    const innerH = height - margin.top - margin.bottom;

    const svg = d3.select(svgEl);
    svg.selectAll('*').remove();

    const g = svg
      .append('g')
      .attr('transform', `translate(${margin.left},${margin.top})`);

    const maxStep = Math.max(20, telemetry[telemetry.length - 1]?.step ?? 20);
    const x = d3.scaleLinear().domain([0, maxStep]).range([0, innerW]);
    const isRate = metricMode === 'lockRate' || metricMode === 'costPerOp';
    const maxVal =
      metricMode === 'costPerOp'
        ? Math.max(
            20,
            ...telemetry.flatMap((pt) => enabledAlgos.map((id) => pt.costPerOp[id] ?? 0))
          )
        : metricMode === 'lockRate'
          ? Math.max(
              2.0,
              ...telemetry.flatMap((pt) => enabledAlgos.map((id) => pt.lockRates[id] ?? 0))
            )
          : 100;
    const yDomainMax =
      metricMode === 'costPerOp'
        ? Math.ceil(maxVal / 10) * 10
        : metricMode === 'lockRate'
          ? Math.ceil(maxVal * 2) / 2
          : 100;
    const y = d3.scaleLinear().domain([0, yDomainMax]).range([innerH, 0]);

    // Oscilloscope outer frame
    g.append('rect')
      .attr('width', innerW)
      .attr('height', innerH)
      .attr('fill', 'none')
      .attr('stroke', '#242930');

    const yTicks = isRate
      ? [0, yDomainMax * 0.25, yDomainMax * 0.5, yDomainMax * 0.75, yDomainMax]
      : [0, 25, 50, 75, 100];

    for (const tick of yTicks) {
      g.append('line')
        .attr('x1', 0)
        .attr('x2', innerW)
        .attr('y1', y(tick))
        .attr('y2', y(tick))
        .attr('stroke', '#171b21')
        .attr('stroke-dasharray', tick === 0 || tick === yDomainMax ? null : '2,3');

      g.append('text')
        .attr('x', -8)
        .attr('y', y(tick) + 3)
        .attr('text-anchor', 'end')
        .attr('fill', '#666d78')
        .attr('font-family', 'IBM Plex Mono, monospace')
        .attr('font-size', 9.5)
        .text(
          metricMode === 'costPerOp'
            ? tick.toFixed(0)
            : metricMode === 'lockRate'
              ? tick.toFixed(1)
              : `${tick}%`
        );
    }

    for (const t of x.ticks(8)) {
      g.append('line')
        .attr('x1', x(t))
        .attr('x2', x(t))
        .attr('y1', 0)
        .attr('y2', innerH)
        .attr('stroke', '#13161b');

      g.append('text')
        .attr('x', x(t))
        .attr('y', innerH + 17)
        .attr('text-anchor', 'middle')
        .attr('fill', '#666d78')
        .attr('font-family', 'IBM Plex Mono, monospace')
        .attr('font-size', 9)
        .text(`${t}`);
    }

    if (telemetry.length === 0) {
      g.append('text')
        .attr('x', innerW / 2)
        .attr('y', innerH / 2)
        .attr('text-anchor', 'middle')
        .attr('fill', '#525862')
        .attr('font-family', 'IBM Plex Mono, monospace')
        .attr('font-size', 11)
        .text('# press [SPACE] or +100 to capture traces...');
      return;
    }

    for (const pt of telemetry) {
      if (pt.agingTick) {
        g.append('line')
          .attr('x1', x(pt.step))
          .attr('x2', x(pt.step))
          .attr('y1', 0)
          .attr('y2', innerH)
          .attr('stroke', 'rgba(74, 222, 128, 0.22)')
          .attr('stroke-width', 1);
      }
    }

    const ordered = [...enabledAlgos].sort((a, b) => {
      const rank = (x: AlgoId) => (x === 'mglru_fg_rd' ? 2 : x === 'mglru_fg' ? 1 : 0);
      return rank(a) - rank(b);
    });

    for (const id of ordered) {
      const meta = ALGO_META[id];
      const isHighlight = id === 'mglru_fg' || id === 'mglru_fg_rd';
      const lineGen = d3
        .line<TelemetryPoint>()
        .x((d) => x(d.step))
        .y((d) =>
          y(
            metricMode === 'costPerOp'
              ? d.costPerOp[id]
              : metricMode === 'lockRate'
                ? d.lockRates[id]
                : (metricMode === 'hitRate' ? d.hitRates[id] : d.rollingHitRates[id]) * 100
          )
        )
        .curve(d3.curveMonotoneX);

      g.append('path')
        .datum(telemetry)
        .attr('fill', 'none')
        .attr('stroke', meta.color)
        .attr('stroke-width', isHighlight ? 2.3 : 1.5)
        .attr('stroke-opacity', isHighlight ? 1 : 0.85)
        .attr('d', lineGen);
    }

    const hoverLine = g
      .append('line')
      .attr('y1', 0)
      .attr('y2', innerH)
      .attr('stroke', '#8c929b')
      .attr('stroke-dasharray', '3,2')
      .style('display', 'none');

    g.append('rect')
      .attr('width', innerW)
      .attr('height', innerH)
      .attr('fill', 'transparent')
      .style('cursor', 'crosshair')
      .on('mousemove', (event) => {
        const [mx] = d3.pointer(event);
        const stepVal = x.invert(mx);
        hoverLine.attr('x1', mx).attr('x2', mx).style('display', null);
        onHoverStep(stepVal);
      })
      .on('mouseleave', () => {
        hoverLine.style('display', 'none');
        onHoverStep(null);
      });
  }, [telemetry, enabledAlgos, metricMode, onHoverStep]);

  return (
    <div className="k-inset p-1">
      <svg ref={svgRef} viewBox="0 0 1040 270" className="h-[260px] w-full select-none" />
    </div>
  );
}

/* =========================== ACTIVE STABILITY SCOPE =========================== */

function ActiveStabilitySvgChart({ telemetry }: { telemetry: TelemetryPoint[] }) {
  const svgRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    const svgEl = svgRef.current;
    if (!svgEl) return;

    const width = 620;
    const height = 205;
    const margin = { top: 12, right: 16, bottom: 24, left: 40 };
    const innerW = width - margin.left - margin.right;
    const innerH = height - margin.top - margin.bottom;

    const svg = d3.select(svgEl);
    svg.selectAll('*').remove();

    const g = svg
      .append('g')
      .attr('transform', `translate(${margin.left},${margin.top})`);

    const maxStep = Math.max(20, telemetry[telemetry.length - 1]?.step ?? 20);
    const x = d3.scaleLinear().domain([0, maxStep]).range([0, innerW]);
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
        .attr('x', -6)
        .attr('y', y(tick) + 3)
        .attr('text-anchor', 'end')
        .attr('fill', '#666d78')
        .attr('font-family', 'IBM Plex Mono, monospace')
        .attr('font-size', 9)
        .text(`${tick}%`);
    }

    if (telemetry.length === 0) return;

    const quartet: AlgoId[] = ['clru', 'mglru_base', 'mglru_fg', 'mglru_fg_rd'];
    for (const id of quartet) {
      const meta = ALGO_META[id];
      const lineGen = d3
        .line<TelemetryPoint>()
        .x((d) => x(d.step))
        .y((d) => y(d.activeRatios[id] * 100))
        .curve(d3.curveStepAfter);

      g.append('path')
        .datum(telemetry)
        .attr('fill', 'none')
        .attr('stroke', meta.color)
        .attr('stroke-width', id === 'mglru_fg' || id === 'mglru_fg_rd' ? 2.0 : 1.5)
        .attr('stroke-dasharray', id === 'clru' ? '4,3' : id === 'mglru_fg_rd' ? '2,2' : null)
        .attr('d', lineGen);
    }

    const leg = g.append('g').attr('transform', `translate(${innerW - 268}, 5)`);
    quartet.forEach((id, i) => {
      const meta = ALGO_META[id];
      leg
        .append('line')
        .attr('x1', i * 67)
        .attr('x2', i * 67 + 12)
        .attr('y1', 4)
        .attr('y2', 4)
        .attr('stroke', meta.color)
        .attr('stroke-width', 2)
        .attr('stroke-dasharray', id === 'clru' ? '3,2' : id === 'mglru_fg_rd' ? '2,2' : null);
      leg
        .append('text')
        .attr('x', i * 67 + 16)
        .attr('y', 7)
        .attr('fill', meta.color)
        .attr('font-family', 'IBM Plex Mono, monospace')
        .attr('font-size', 8.5)
        .text(meta.shortName);
    });
  }, [telemetry]);

  return (
    <div className="k-inset p-1">
      <svg ref={svgRef} viewBox="0 0 620 205" className="h-[200px] w-full select-none" />
    </div>
  );
}

/* =========================== RECLAIM COUNTERS =========================== */

function ReclaimBars({ snapshot }: { snapshot: SimulatorSnapshot }) {
  const maxEvict = Math.max(
    1,
    ...ALL_ALGO_IDS.map((id) => snapshot.algos[id].metrics.evictions)
  );
  const maxScan = Math.max(
    1,
    ...ALL_ALGO_IDS.map((id) => snapshot.algos[id].metrics.scanned)
  );

  return (
    <>
      {ALL_ALGO_IDS.map((id) => {
        const meta = ALGO_META[id];
        const m = snapshot.algos[id].metrics;
        const evictPct = (m.evictions / maxEvict) * 100;
        const scanPct = (m.scanned / maxScan) * 100;
        return (
          <div
            key={id}
            className="k-inset px-2.5 py-1.5 font-mono text-[10px] tabular-nums"
          >
            <div className="mb-1 flex items-center justify-between">
              <span className="font-bold" style={{ color: meta.color }}>
                {meta.name}
              </span>
              <span className="text-[#7a818c]">
                ev=<b className="text-[#ef4444]">{m.evictions}</b> scan=
                <b className="text-[#d4d4cc]">{m.scanned}</b>
                {m.refilled > 0 && (
                  <>
                    {' '}
                    rf=<b className="text-[#38bdf8]">{m.refilled}</b>
                  </>
                )}{' '}
                reflt=<b className="text-[#f59e0b]">{m.refaults}</b>
              </span>
            </div>
            <div className="flex flex-col gap-1">
              <div className="h-1.5 w-full bg-[#171a1f]">
                <div
                  className="h-full bg-[#ef4444]/80 transition-all duration-150"
                  style={{ width: `${evictPct}%` }}
                />
              </div>
              <div className="h-1 w-full bg-[#171a1f]">
                <div
                  className="h-full bg-[#38bdf8]/60 transition-all duration-150"
                  style={{ width: `${scanPct}%` }}
                />
              </div>
            </div>
          </div>
        );
      })}
    </>
  );
}

/* =========================== MM COST SCORE BARS =========================== */

function CostScoreBars({ snapshot }: { snapshot: SimulatorSnapshot }) {
  const maxScore = Math.max(
    1,
    ...ALL_ALGO_IDS.map((id) => snapshot.algos[id].metrics.costScore)
  );
  const minScore = Math.max(
    1,
    Math.min(...ALL_ALGO_IDS.map((id) => snapshot.algos[id].metrics.costScore))
  );

  return (
    <>
      {ALL_ALGO_IDS.map((id) => {
        const meta = ALGO_META[id];
        const m = snapshot.algos[id].metrics;
        const scanPart = m.scanned + m.refilled + m.ptScans; // weight ×1
        const rmapPart = m.rmapWalks * 10; // weight ×10
        const lockPart = m.lockAcquires * 10; // weight ×10
        const scanPct = (scanPart / maxScore) * 100;
        const rmapPct = (rmapPart / maxScore) * 100;
        const lockPct = (lockPart / maxScore) * 100;
        return (
          <div
            key={id}
            className="k-inset px-2.5 py-1.5 font-mono text-[10px] tabular-nums"
            title={`${meta.name}: cost=${m.costScore} (${m.costPerOp.toFixed(1)}/op) | scan(×1)=${scanPart} [pgscan=${m.scanned} pgrefill=${m.refilled} pt=${m.ptScans}] | rmap(×10)=${rmapPart} [${m.rmapWalks} walks] | lru_lock(×10)=${lockPart} [${m.lockAcquires} locks, hit=${m.hitLockAcquires}]`}
          >
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="font-bold" style={{ color: meta.color }}>
                {meta.name}
              </span>
              <span className="text-[#7a818c]">
                <b
                  className={
                    m.costScore <= minScore * 1.25
                      ? 'text-[#4ade80]'
                      : m.costScore <= minScore * 2.2
                        ? 'text-[#fbbf24]'
                        : 'text-[#ef4444]'
                  }
                >
                  {m.costScore}
                </b>{' '}
                s:<span className="text-[#38bdf8]">{scanPart}</span>{' '}
                r:<span className="text-[#c084fc]">{m.rmapWalks}</span>{' '}
                l:<span className="text-[#f59e0b]">{m.lockAcquires}</span>
              </span>
            </div>
            {/* Stacked Cost Score bar: cyan=scan(×1), lavender=rmap(×10), amber=lru_lock(×10) */}
            <div className="flex h-2 w-full bg-[#171a1f]">
              {scanPct > 0 && (
                <div
                  className="h-full bg-[#38bdf8]/80 transition-all duration-150"
                  style={{ width: `${scanPct}%` }}
                />
              )}
              {rmapPct > 0 && (
                <div
                  className="h-full bg-[#c084fc]/85 transition-all duration-150"
                  style={{ width: `${rmapPct}%` }}
                />
              )}
              {lockPct > 0 && (
                <div
                  className="h-full bg-[#f59e0b]/80 transition-all duration-150"
                  style={{ width: `${lockPct}%` }}
                />
              )}
            </div>
          </div>
        );
      })}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 pt-0.5 font-mono text-[9px] text-[#666d78]">
        <span className="flex items-center gap-1">
          <span className="inline-block h-2 w-2 bg-[#38bdf8]/80" />
          scan (×1)
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block h-2 w-2 bg-[#c084fc]/85" />
          rmap (×10)
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block h-2 w-2 bg-[#f59e0b]/80" />
          lru_lock (×10)
        </span>
      </div>
    </>
  );
}
