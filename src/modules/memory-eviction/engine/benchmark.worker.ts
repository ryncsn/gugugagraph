import {
  runCapacitySweep,
  runHeadToHeadBenchmark,
  runZipfSweep,
  type BenchmarkRow,
  type CapacitySweepPoint,
  type ZipfSweepPoint,
} from './simulator';
import type { WorkloadId } from './workloads';

export type BenchmarkWorkerRequest =
  | {
      kind: 'run_matrix_and_zipf';
      jobId: number;
      workloadIds: WorkloadId[];
      thetas: number[];
      capacity: number;
      steps: number;
      enableShadowRefault: boolean;
      swappiness: number;
    }
  | {
      kind: 'run_mrc';
      jobId: number;
      mrcWorkload: WorkloadId;
      mrcCaps: number[];
      steps: number;
      enableShadowRefault: boolean;
      refCapacity: number;
      swappiness: number;
    };

export type BenchmarkWorkerResponse =
  | {
      kind: 'row';
      jobId: number;
      row: BenchmarkRow;
      completed: number;
      total: number;
      nextLabel: string;
    }
  | {
      kind: 'zipf_point';
      jobId: number;
      point: ZipfSweepPoint;
      completed: number;
      total: number;
    }
  | {
      kind: 'matrix_done';
      jobId: number;
      elapsedMs: number;
    }
  | {
      kind: 'mrc_point';
      jobId: number;
      point: CapacitySweepPoint;
      completed: number;
      total: number;
    }
  | {
      kind: 'mrc_done';
      jobId: number;
      elapsedMs: number;
    };

const ctx = self as unknown as {
  onmessage: ((ev: MessageEvent<BenchmarkWorkerRequest>) => void) | null;
  postMessage: (msg: BenchmarkWorkerResponse) => void;
};

ctx.onmessage = (ev: MessageEvent<BenchmarkWorkerRequest>) => {
  const msg = ev.data;
  const t0 = performance.now();

  if (msg.kind === 'run_matrix_and_zipf') {
    const total = msg.workloadIds.length + msg.thetas.length;
    let completed = 0;

    for (let i = 0; i < msg.workloadIds.length; i++) {
      const wid = msg.workloadIds[i];
      const [row] = runHeadToHeadBenchmark(
        [wid],
        msg.capacity,
        msg.steps,
        msg.enableShadowRefault,
        msg.swappiness
      );
      completed++;
      const nextLabel =
        i + 1 < msg.workloadIds.length
          ? msg.workloadIds[i + 1]
          : `zipf θ=${msg.thetas[0]?.toFixed(2) ?? ''}`;
      ctx.postMessage({
        kind: 'row',
        jobId: msg.jobId,
        row,
        completed,
        total,
        nextLabel,
      });
    }

    for (let i = 0; i < msg.thetas.length; i++) {
      const theta = msg.thetas[i];
      const [point] = runZipfSweep(
        msg.capacity,
        [theta],
        msg.steps,
        msg.enableShadowRefault
      );
      completed++;
      ctx.postMessage({
        kind: 'zipf_point',
        jobId: msg.jobId,
        point,
        completed,
        total,
      });
    }

    ctx.postMessage({
      kind: 'matrix_done',
      jobId: msg.jobId,
      elapsedMs: Math.round(performance.now() - t0),
    });
    return;
  }

  if (msg.kind === 'run_mrc') {
    const total = msg.mrcCaps.length;
    for (let i = 0; i < msg.mrcCaps.length; i++) {
      const cap = msg.mrcCaps[i];
      const [point] = runCapacitySweep(
        msg.mrcWorkload,
        [cap],
        msg.steps,
        msg.enableShadowRefault,
        msg.refCapacity,
        msg.swappiness
      );
      ctx.postMessage({
        kind: 'mrc_point',
        jobId: msg.jobId,
        point,
        completed: i + 1,
        total,
      });
    }
    ctx.postMessage({
      kind: 'mrc_done',
      jobId: msg.jobId,
      elapsedMs: Math.round(performance.now() - t0),
    });
  }
};
