import type { AlgoMetrics, WorkloadTag } from '../types';
import type { PageTableStats } from './pageTable';

const ROLLING_WINDOW = 64;

/**
 * Kernel MM cost weights enforced by `LinuxMMModel` (`mm/vmstat` telemetry):
 * - `COST_SCAN = 1`: per folio walked (`PGSCAN` / `PGREFILL`) or PTE inspected in forward walk
 * - `COST_RMAP = 10`: per reverse-mapping lookup (`folio_referenced()`)
 * - `COST_LRU_LOCK = 10`: per `lruvec->lru_lock` acquisition
 */
export const COST_SCAN = 1;
export const COST_RMAP = 10;
export const COST_LRU_LOCK = 10;

export class VmstatTracker {
  accesses = 0;
  hits = 0;
  misses = 0;
  evictions = 0;
  anonEvictions = 0;
  fileEvictions = 0;
  refaults = 0;
  promotions = 0;
  agingCycles = 0;
  scanned = 0;
  refilled = 0;
  ptScans = 0;
  lockAcquires = 0;
  hitLockAcquires = 0;
  atomicOps = 0;
  lazyPromotions = 0;
  rmapWalks = 0;
  lookaroundHits = 0;
  ptWalkYoung = 0;

  private windowBuf = new Uint8Array(ROLLING_WINDOW);
  private windowIdx = 0;
  private windowCount = 0;
  private windowHits = 0;
  private seenHotPages = new Set<number>();

  reset(): void {
    this.accesses = 0;
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
    this.anonEvictions = 0;
    this.fileEvictions = 0;
    this.refaults = 0;
    this.promotions = 0;
    this.agingCycles = 0;
    this.scanned = 0;
    this.refilled = 0;
    this.ptScans = 0;
    this.lockAcquires = 0;
    this.hitLockAcquires = 0;
    this.atomicOps = 0;
    this.lazyPromotions = 0;
    this.rmapWalks = 0;
    this.lookaroundHits = 0;
    this.ptWalkYoung = 0;
    this.windowBuf.fill(0);
    this.windowIdx = 0;
    this.windowCount = 0;
    this.windowHits = 0;
    this.seenHotPages.clear();
  }

  recordAccess(pageId: number, tag: WorkloadTag, isHit: boolean): void {
    this.accesses++;
    if (tag === 'hot' || tag === 'phase_b' || tag === 'exec') {
      this.seenHotPages.add(pageId);
    }

    if (this.windowCount === ROLLING_WINDOW) {
      this.windowHits -= this.windowBuf[this.windowIdx];
    } else {
      this.windowCount++;
    }

    const val = isHit ? 1 : 0;
    this.windowBuf[this.windowIdx] = val;
    this.windowHits += val;
    this.windowIdx = (this.windowIdx + 1) % ROLLING_WINDOW;

    if (isHit) {
      this.hits++;
    } else {
      this.misses++;
    }
  }

  snapshot(
    activeCount: number,
    inactiveCount: number,
    hotResident: number,
    anonResident = 0,
    fileResident = 0,
    ptStats?: PageTableStats
  ): AlgoMetrics {
    const totalRes = activeCount + inactiveCount;
    const hitRate = this.accesses > 0 ? this.hits / this.accesses : 0;
    const missRate = this.accesses > 0 ? this.misses / this.accesses : 0;
    // Effective throughput model: RAM hit = 1 cost unit, storage/swap miss = 50 cost units
    const avgCost = hitRate * 1 + missRate * 50;
    const effectiveIops = this.accesses > 0 ? Math.round(1000 / avgCost) : 0;
    // Pure lruvec->lru_lock acquisitions per op (rmap walks are tracked separately in rmapWalks & costScore)
    const lockRate = this.accesses > 0 ? this.lockAcquires / this.accesses : 0;
    const costScore =
      (this.scanned + this.refilled + this.ptScans) * COST_SCAN +
      this.rmapWalks * COST_RMAP +
      this.lockAcquires * COST_LRU_LOCK;
    const costPerOp = this.accesses > 0 ? costScore / this.accesses : 0;

    return {
      accesses: this.accesses,
      hits: this.hits,
      misses: this.misses,
      hitRate,
      missRate,
      effectiveIops,
      rollingHitRate: this.windowCount > 0 ? this.windowHits / this.windowCount : 0,
      evictions: this.evictions,
      anonEvictions: this.anonEvictions,
      fileEvictions: this.fileEvictions,
      anonResident,
      fileResident,
      refaults: this.refaults,
      promotions: this.promotions,
      agingCycles: this.agingCycles,
      scanned: this.scanned,
      refilled: this.refilled,
      ptScans: this.ptScans,
      activeCount,
      inactiveCount,
      activeRatio: totalRes > 0 ? activeCount / totalRes : 0,
      hotResident,
      hotTotalSeen: this.seenHotPages.size,
      lockAcquires: this.lockAcquires,
      hitLockAcquires: this.hitLockAcquires,
      atomicOps: this.atomicOps,
      lazyPromotions: this.lazyPromotions,
      rmapWalks: this.rmapWalks,
      lookaroundHits: this.lookaroundHits,
      ptWalkYoung: this.ptWalkYoung,
      mappedPtes: ptStats?.mappedPtes ?? 0,
      pmdCount: ptStats?.pmdCount ?? 0,
      youngPtes: ptStats?.youngPtes ?? 0,
      costScore,
      costPerOp,
      lockRate,
    };
  }
}

export function isHotTag(tag: WorkloadTag): boolean {
  return tag === 'hot' || tag === 'phase_b' || tag === 'exec';
}
