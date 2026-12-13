import { ALL_ALGO_IDS, createAlgorithm } from './algorithms';
import type {
  AlgoId,
  AlgoOptions,
  AlgoRunnerState,
  CacheAlgorithm,
  PageAccessRequest,
  SimEventLog,
  TelemetryPoint,
} from './types';
import { WorkloadStream, type WorkloadId } from './workloads';

export interface SimulatorConfig {
  workloadId: WorkloadId;
  capacity: number;
  zipfTheta: number;
  swappiness: number;
  channelMode: 'auto' | 'fd' | 'mapped' | 'mixed';
  enableShadowRefault: boolean;
  seed: number;
}

export interface SimulatorSnapshot {
  step: number;
  lastRequest: PageAccessRequest | null;
  phaseLabel: string;
  algos: Record<AlgoId, AlgoRunnerState>;
  telemetry: TelemetryPoint[];
  recentEvents: SimEventLog[];
  recentEventsByAlgo: Record<AlgoId, SimEventLog[]>;
}

const MAX_TELEMETRY_POINTS = 400;
const MAX_RECENT_EVENTS = 60;

export class MultiAlgoSimulator {
  private config: SimulatorConfig;
  private instances: Record<AlgoId, CacheAlgorithm>;
  private stream: WorkloadStream;
  private stepCount = 0;
  private lastRequest: PageAccessRequest | null = null;
  private lastEvents: Record<AlgoId, SimEventLog | null>;
  private telemetry: TelemetryPoint[] = [];
  private recentEvents: SimEventLog[] = [];
  private recentEventsByAlgo: Record<AlgoId, SimEventLog[]>;
  private telemetryStride = 1;

  constructor(config: SimulatorConfig) {
    this.config = { ...config };
    this.instances = this.buildInstances(config);
    this.stream = new WorkloadStream({
      workloadId: config.workloadId,
      capacity: config.capacity,
      zipfTheta: config.zipfTheta,
      channelMode: config.channelMode,
      seed: config.seed,
    });
    this.lastEvents = this.emptyEventMap();
    this.recentEventsByAlgo = this.emptyEventListMap();
  }

  private emptyEventListMap(): Record<AlgoId, SimEventLog[]> {
    return Object.fromEntries(ALL_ALGO_IDS.map((id) => [id, []])) as unknown as Record<
      AlgoId,
      SimEventLog[]
    >;
  }

  private emptyEventMap(): Record<AlgoId, SimEventLog | null> {
    return Object.fromEntries(ALL_ALGO_IDS.map((id) => [id, null])) as unknown as Record<
      AlgoId,
      SimEventLog | null
    >;
  }

  private buildInstances(cfg: SimulatorConfig): Record<AlgoId, CacheAlgorithm> {
    const opts: AlgoOptions = {
      enableShadowRefault: cfg.enableShadowRefault,
      swappiness: cfg.swappiness,
    };
    const rec = {} as Record<AlgoId, CacheAlgorithm>;
    for (const id of ALL_ALGO_IDS) {
      rec[id] = createAlgorithm(id, cfg.capacity, opts);
    }
    return rec;
  }

  reset(nextConfig?: Partial<SimulatorConfig>): void {
    if (nextConfig) {
      this.config = { ...this.config, ...nextConfig };
    }
    const opts: AlgoOptions = {
      enableShadowRefault: this.config.enableShadowRefault,
      swappiness: this.config.swappiness,
    };
    for (const id of ALL_ALGO_IDS) {
      this.instances[id].reset(this.config.capacity, opts);
    }
    this.stream = new WorkloadStream({
      workloadId: this.config.workloadId,
      capacity: this.config.capacity,
      zipfTheta: this.config.zipfTheta,
      channelMode: this.config.channelMode,
      seed: this.config.seed,
    });
    this.stepCount = 0;
    this.lastRequest = null;
    this.lastEvents = this.emptyEventMap();
    this.telemetry = [];
    this.recentEvents = [];
    this.recentEventsByAlgo = this.emptyEventListMap();
    this.telemetryStride = 1;
  }

  getConfig(): SimulatorConfig {
    return { ...this.config };
  }

  enqueueCustom(requests: Array<Omit<PageAccessRequest, 'step'>>): void {
    for (const req of requests) {
      this.stream.enqueueCustom(req);
    }
  }

  stepMany(count: number): void {
    for (let i = 0; i < count; i++) {
      this.stepOne();
    }
  }

  stepCustom(req: Omit<PageAccessRequest, 'step'>): void {
    const fullReq: PageAccessRequest = { ...req, step: this.stepCount + 1 };
    this.applyRequest(fullReq);
  }

  stepOne(): void {
    const req = this.stream.next();
    req.step = this.stepCount + 1;
    this.applyRequest(req);
  }

  triggerMglruAging(): void {
    const fgRdEv = this.instances.mglru_fg_rd.triggerAging?.(this.stepCount, 'manual trigger');
    const fgEv = this.instances.mglru_fg.triggerAging?.(this.stepCount, 'manual trigger');
    const baseEv = this.instances.mglru_base.triggerAging?.(this.stepCount, 'manual trigger');
    if (fgRdEv) {
      this.lastEvents.mglru_fg_rd = fgRdEv;
      this.pushRecentEvent(fgRdEv);
      this.pushAlgoEvent('mglru_fg_rd', fgRdEv);
    }
    if (fgEv) {
      this.lastEvents.mglru_fg = fgEv;
      this.pushRecentEvent(fgEv);
      this.pushAlgoEvent('mglru_fg', fgEv);
    }
    if (baseEv) {
      this.lastEvents.mglru_base = baseEv;
      this.pushRecentEvent(baseEv);
      this.pushAlgoEvent('mglru_base', baseEv);
    }
    this.recordTelemetry(true);
  }

  private pushRecentEvent(ev: SimEventLog): void {
    this.recentEvents.unshift(ev);
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents.length = MAX_RECENT_EVENTS;
    }
  }

  private pushAlgoEvent(id: AlgoId, ev: SimEventLog): void {
    const arr = this.recentEventsByAlgo[id];
    arr.unshift(ev);
    if (arr.length > MAX_RECENT_EVENTS) {
      arr.length = MAX_RECENT_EVENTS;
    }
  }

  private applyRequest(req: PageAccessRequest): void {
    this.stepCount++;
    this.lastRequest = req;
    let agedAny = false;

    for (const id of ALL_ALGO_IDS) {
      const ev = this.instances[id].access(req);
      this.lastEvents[id] = ev;
      this.pushAlgoEvent(id, ev);
      if ((id === 'mglru_fg' || id === 'mglru_fg_rd') && ev.aged) {
        agedAny = true;
      }
    }

    // Log key kernel events to trace (MGLRU-FG always, plus interesting diffs)
    if (this.lastEvents.mglru_fg) {
      this.pushRecentEvent(this.lastEvents.mglru_fg);
    }

    // Record telemetry sample (downsample gracefully for long runs)
    if (this.stepCount <= 60 || this.stepCount % this.telemetryStride === 0 || agedAny) {
      this.recordTelemetry(agedAny);
    }
  }

  private recordTelemetry(agingTick: boolean): void {
    const hitRates = {} as Record<AlgoId, number>;
    const rollingHitRates = {} as Record<AlgoId, number>;
    const activeRatios = {} as Record<AlgoId, number>;
    const evictions = {} as Record<AlgoId, number>;
    const refaults = {} as Record<AlgoId, number>;
    const hotResident = {} as Record<AlgoId, number>;
    const lockRates = {} as Record<AlgoId, number>;
    const costPerOp = {} as Record<AlgoId, number>;

    for (const id of ALL_ALGO_IDS) {
      const m = this.instances[id].getMetrics();
      hitRates[id] = m.hitRate;
      rollingHitRates[id] = m.rollingHitRate;
      activeRatios[id] = m.activeRatio;
      evictions[id] = m.evictions;
      refaults[id] = m.refaults;
      hotResident[id] = m.hotResident;
      lockRates[id] = m.lockRate;
      costPerOp[id] = m.costPerOp;
    }

    this.telemetry.push({
      step: this.stepCount,
      phaseLabel: this.lastRequest?.phaseLabel,
      hitRates,
      rollingHitRates,
      activeRatios,
      evictions,
      refaults,
      hotResident,
      lockRates,
      costPerOp,
      agingTick,
    });

    if (this.telemetry.length > MAX_TELEMETRY_POINTS) {
      // Thin by keeping every 2nd point (preserving last point)
      const thinned: TelemetryPoint[] = [];
      for (let i = 0; i < this.telemetry.length; i += 2) {
        thinned.push(this.telemetry[i]);
      }
      const last = this.telemetry[this.telemetry.length - 1];
      if (thinned[thinned.length - 1] !== last) thinned.push(last);
      this.telemetry = thinned;
      this.telemetryStride = Math.min(32, this.telemetryStride * 2);
    }
  }

  getSnapshot(): SimulatorSnapshot {
    const algos = {} as Record<AlgoId, AlgoRunnerState>;
    for (const id of ALL_ALGO_IDS) {
      algos[id] = {
        id,
        metrics: this.instances[id].getMetrics(),
        visual: this.instances[id].getVisualSnapshot(),
        physicalFrames: this.instances[id].getPhysicalFrames(),
        lastEvent: this.lastEvents[id],
      };
    }
    const recentEventsByAlgo = {} as Record<AlgoId, SimEventLog[]>;
    for (const id of ALL_ALGO_IDS) {
      recentEventsByAlgo[id] = this.recentEventsByAlgo[id].slice();
    }
    return {
      step: this.stepCount,
      lastRequest: this.lastRequest,
      phaseLabel: this.lastRequest?.phaseLabel ?? 'Ready',
      algos,
      telemetry: this.telemetry.slice(),
      recentEvents: this.recentEvents.slice(),
      recentEventsByAlgo,
    };
  }
}

export interface BenchmarkRow {
  workloadId: WorkloadId;
  workloadName: string;
  steps: number;
  hitRates: Record<AlgoId, number>;
  missRates: Record<AlgoId, number>;
  effectiveIops: Record<AlgoId, number>;
  activeStdev: Record<AlgoId, number>;
  refaults: Record<AlgoId, number>;
  evictions: Record<AlgoId, number>;
  lockAcquires: Record<AlgoId, number>;
  hitLockAcquires: Record<AlgoId, number>;
  lockRates: Record<AlgoId, number>;
  costScores: Record<AlgoId, number>;
  costPerOp: Record<AlgoId, number>;
}

export interface ZipfSweepPoint {
  theta: number;
  hitRates: Record<AlgoId, number>;
}

export interface CapacitySweepPoint {
  capacity: number;
  hitRates: Record<AlgoId, number>;
}

function calcStdev(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

/**
 * High-speed deterministic batch benchmark runner (runs entirely in-browser in <250ms).
 */
export function runHeadToHeadBenchmark(
  workloadIds: WorkloadId[],
  capacity: number,
  stepsPerWorkload = 1600,
  enableShadowRefault = true,
  swappiness = 100
): BenchmarkRow[] {
  const rows: BenchmarkRow[] = [];

  for (const wid of workloadIds) {
    const opts: AlgoOptions = { enableShadowRefault, swappiness };
    const algos = {} as Record<AlgoId, CacheAlgorithm>;
    const activeSeries = {} as Record<AlgoId, number[]>;
    for (const id of ALL_ALGO_IDS) {
      algos[id] = createAlgorithm(id, capacity, opts);
      activeSeries[id] = [];
    }

    const stream = new WorkloadStream({
      workloadId: wid,
      capacity,
      zipfTheta: 1.1,
      channelMode: 'auto',
      seed: 0x20261209,
    });

    // Stationary FIO Zipf benchmark uses a ramp_time warmup (`--ramp_time=120s --runtime=600s`)
    // so compulsory empty-RAM cold misses don't dilute steady-state replacement & cost metrics.
    const measureRamp = wid === 'zipf_fio' ? Math.max(capacity * 4, Math.floor(stepsPerWorkload * 0.25)) : 0;
    const totalSteps = stepsPerWorkload + measureRamp;
    const baseMetrics = {} as Record<AlgoId, ReturnType<CacheAlgorithm['getMetrics']>>;

    const warmup = Math.max(measureRamp, Math.floor(totalSteps * 0.15));
    for (let s = 1; s <= totalSteps; s++) {
      const req = stream.next();
      for (const id of ALL_ALGO_IDS) {
        algos[id].access(req);
        if (s > warmup && s % 10 === 0) {
          activeSeries[id].push(algos[id].getMetrics().activeRatio * 100);
        }
      }
      if (measureRamp > 0 && s === measureRamp) {
        for (const id of ALL_ALGO_IDS) {
          baseMetrics[id] = algos[id].getMetrics();
        }
      }
    }

    const hitRates = {} as Record<AlgoId, number>;
    const missRates = {} as Record<AlgoId, number>;
    const effectiveIops = {} as Record<AlgoId, number>;
    const activeStdev = {} as Record<AlgoId, number>;
    const refaults = {} as Record<AlgoId, number>;
    const evictions = {} as Record<AlgoId, number>;
    const lockAcquires = {} as Record<AlgoId, number>;
    const hitLockAcquires = {} as Record<AlgoId, number>;
    const lockRates = {} as Record<AlgoId, number>;
    const costScores = {} as Record<AlgoId, number>;
    const costPerOp = {} as Record<AlgoId, number>;

    for (const id of ALL_ALGO_IDS) {
      const m = algos[id].getMetrics();
      if (measureRamp > 0) {
        const b = baseMetrics[id];
        const steadyHits = m.hits - b.hits;
        const steadyMisses = m.misses - b.misses;
        const steadyOps = steadyHits + steadyMisses;
        const hr = steadyOps > 0 ? steadyHits / steadyOps : m.hitRate;
        const mr = steadyOps > 0 ? steadyMisses / steadyOps : m.missRate;
        const dLocks = m.lockAcquires - b.lockAcquires;
        const dHitLocks = m.hitLockAcquires - b.hitLockAcquires;
        const dCost = m.costScore - b.costScore;
        hitRates[id] = hr;
        missRates[id] = mr;
        effectiveIops[id] = steadyOps > 0 ? Math.round(1000 / (hr * 1 + mr * 50)) : m.effectiveIops;
        refaults[id] = m.refaults - b.refaults;
        evictions[id] = m.evictions - b.evictions;
        lockAcquires[id] = dLocks;
        hitLockAcquires[id] = dHitLocks;
        lockRates[id] = steadyOps > 0 ? dLocks / steadyOps : m.lockRate;
        costScores[id] = dCost;
        costPerOp[id] = steadyOps > 0 ? dCost / steadyOps : m.costPerOp;
      } else {
        hitRates[id] = m.hitRate;
        missRates[id] = m.missRate;
        effectiveIops[id] = m.effectiveIops;
        refaults[id] = m.refaults;
        evictions[id] = m.evictions;
        lockAcquires[id] = m.lockAcquires;
        hitLockAcquires[id] = m.hitLockAcquires;
        lockRates[id] = m.lockRate;
        costScores[id] = m.costScore;
        costPerOp[id] = m.costPerOp;
      }
      activeStdev[id] = calcStdev(activeSeries[id]);
    }

    rows.push({
      workloadId: wid,
      workloadName: wid,
      steps: stepsPerWorkload,
      hitRates,
      missRates,
      effectiveIops,
      activeStdev,
      refaults,
      evictions,
      lockAcquires,
      hitLockAcquires,
      lockRates,
      costScores,
      costPerOp,
    });
  }

  return rows;
}

export function runZipfSweep(
  capacity: number,
  thetas = [0.7, 0.85, 1.0, 1.15, 1.3, 1.45],
  steps = 2000,
  enableShadowRefault = true
): ZipfSweepPoint[] {
  const rampSteps = Math.max(capacity * 4, Math.floor(steps * 0.25));
  return thetas.map((theta) => {
    const opts: AlgoOptions = { enableShadowRefault, swappiness: 0 };
    const algos = {} as Record<AlgoId, CacheAlgorithm>;
    for (const id of ALL_ALGO_IDS) {
      algos[id] = createAlgorithm(id, capacity, opts);
    }
    const stream = new WorkloadStream({
      workloadId: 'zipf_fio',
      capacity,
      zipfTheta: theta,
      channelMode: 'fd',
      seed: 0x51a7f00d,
    });
    const baseHits = {} as Record<AlgoId, number>;
    const baseAccesses = {} as Record<AlgoId, number>;
    for (let s = 1; s <= rampSteps + steps; s++) {
      const req = stream.next();
      for (const id of ALL_ALGO_IDS) {
        algos[id].access(req);
      }
      if (s === rampSteps) {
        for (const id of ALL_ALGO_IDS) {
          const m = algos[id].getMetrics();
          baseHits[id] = m.hits;
          baseAccesses[id] = m.accesses;
        }
      }
    }
    const hitRates = {} as Record<AlgoId, number>;
    for (const id of ALL_ALGO_IDS) {
      const m = algos[id].getMetrics();
      const steadyOps = m.accesses - baseAccesses[id];
      hitRates[id] = steadyOps > 0 ? (m.hits - baseHits[id]) / steadyOps : m.hitRate;
    }
    return { theta, hitRates };
  });
}

export function runCapacitySweep(
  workloadId: WorkloadId,
  capacities = [64, 96, 128, 160, 192, 256],
  steps = 4000,
  enableShadowRefault = true,
  refWorkingSetCapacity?: number,
  swappiness = 100
): CapacitySweepPoint[] {
  const refCap =
    refWorkingSetCapacity ?? capacities[Math.floor(capacities.length / 2)] ?? 128;
  return capacities.map((capacity) => {
    const opts: AlgoOptions = { enableShadowRefault, swappiness };
    const algos = {} as Record<AlgoId, CacheAlgorithm>;
    for (const id of ALL_ALGO_IDS) {
      algos[id] = createAlgorithm(id, capacity, opts);
    }
    // Use fixed reference working set so Miss Ratio Curve measures real capacity scaling!
    const stream = new WorkloadStream({
      workloadId,
      capacity: refCap,
      zipfTheta: 1.1,
      channelMode: 'auto',
      seed: 0x31415926,
    });
    for (let s = 1; s <= steps; s++) {
      const req = stream.next();
      for (const id of ALL_ALGO_IDS) {
        algos[id].access(req);
      }
    }
    const hitRates = {} as Record<AlgoId, number>;
    for (const id of ALL_ALGO_IDS) {
      hitRates[id] = algos[id].getMetrics().hitRate;
    }
    return { capacity, hitRates };
  });
}
