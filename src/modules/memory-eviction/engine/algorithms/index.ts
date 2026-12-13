import type { AlgoId, AlgoMeta, AlgoOptions, CacheAlgorithm } from '../types';
import { ArcAlgorithm } from './arc';
import { ClruAlgorithm } from './clru';
import { LfuAlgorithm } from './lfu';
import { MglruBaseAlgorithm } from './mglru_base';
import { MglruFgAlgorithm } from './mglru_fg';
import { MglruFgRdAlgorithm } from './mglru_fg_rd';
import { MruAlgorithm } from './mru';
import { PlainLruAlgorithm } from './plainLru';
import { SieveAlgorithm } from './sieve';

export const ALL_ALGO_IDS: AlgoId[] = [
  'mglru_fg_rd',
  'mglru_fg',
  'mglru_base',
  'clru',
  'arc',
  'sieve',
  'lfu',
  'plain_lru',
  'mru',
];

export const ALGO_META: Record<AlgoId, AlgoMeta> = {
  mglru_fg_rd: {
    id: 'mglru_fg_rd',
    name: 'MGLRU-FGRD',
    shortName: 'MGLRU-FGRD',
    family: 'Linux Kernel',
    color: '#bef264', // oscilloscope high-contrast lime
    accentBg: 'rgba(190, 242, 100, 0.13)',
    tagline: 'MGLRU-FG + 2-Tier Cold-Tail Refault Distance & Stalled-Refault Aging',
    flagsCost: '3b refs + 3b gen + evict ts',
    evictionRule: 'd<t/2|ws activates, d<t restores refs; stalled d<=total ages stale young gens',
    pteCollectMode: 'walk_mm + rmap',
    shadowMode: 'XArray',
  },
  mglru_fg: {
    id: 'mglru_fg',
    name: 'MGLRU-FG',
    shortName: 'MGLRU-FG',
    family: 'Linux Kernel',
    color: '#4ade80', // CRT phosphor green
    accentBg: 'rgba(74, 222, 128, 0.12)',
    tagline: 'Frequency-Guided Promotion + 4-Gen Aging + Lockless 3-bit Refs',
    flagsCost: '3b refs + 3b gen (-1 flag)',
    evictionRule: 'Oldest gen tail; proactive FD/PT promotion + soft 1:2 PID',
    pteCollectMode: 'walk_mm + rmap',
    shadowMode: 'XArray',
  },
  mglru_base: {
    id: 'mglru_base',
    name: 'MGLRU (Linux 7.4)',
    shortName: 'MGLRU 7.4',
    family: 'Linux Kernel',
    color: '#38bdf8', // oscilloscope ice-cyan
    accentBg: 'rgba(56, 189, 248, 0.12)',
    tagline: 'Linux 7.4 Mainline · 4-Gen Aging Ring + Eviction-Time 2:3 PID + Sticky PG_workingset',
    flagsCost: '4b (refs+WS) + 3b gen',
    evictionRule: 'Oldest gen tail; FD promoted only at reclaim time',
    pteCollectMode: 'walk_mm + rmap',
    shadowMode: 'XArray',
  },
  clru: {
    id: 'clru',
    name: 'CLRU (2-list)',
    shortName: 'CLRU',
    family: 'Linux Kernel',
    color: '#f59e0b', // Tektronix amber
    accentBg: 'rgba(245, 158, 11, 0.12)',
    tagline: 'Active / Inactive 2-List + Second-Chance PG_referenced',
    flagsCost: 'PG_active + PG_ref + PG_ws',
    evictionRule: 'Inactive tail (R=0); shrink active when inactive_is_low',
    pteCollectMode: 'rmap only',
    shadowMode: 'XArray',
  },
  arc: {
    id: 'arc',
    name: 'ARC (ZFS)',
    shortName: 'ARC',
    family: 'Adaptive / Scan-Resistant',
    color: '#c084fc', // crisp lavender trace
    accentBg: 'rgba(192, 132, 252, 0.12)',
    tagline: 'Recency T1 + Frequency T2 + Ghost B1/B2 Adaptive Target p (rmap on mmap)',
    flagsCost: '4 LRU lists + 2C ghost keys',
    evictionRule: 'Evict T1/T2 LRU via target p; mapped PTE A=1 discovered at REPLACE via rmap (OpenZFS double-caches mmap in Linux page cache)',
    pteCollectMode: 'rmap only',
    shadowMode: 'B1/B2 ghost',
  },
  sieve: {
    id: 'sieve',
    name: 'SIEVE',
    shortName: 'SIEVE',
    family: 'Adaptive / Scan-Resistant',
    color: '#2dd4bf', // signal teal
    accentBg: 'rgba(45, 212, 191, 0.12)',
    tagline: 'Single FIFO Queue + Sweeping Hand + Lockless In-Place Visited Bit',
    flagsCost: '1b visited + 1 hand ptr',
    evictionRule: 'Hand sweeps tail->head, clears V=1 / rmap PTE A=1, evicts first unreferenced',
    pteCollectMode: 'rmap only',
    shadowMode: 'none',
  },
  lfu: {
    id: 'lfu',
    name: 'LFU',
    shortName: 'LFU',
    family: 'Classical',
    color: '#fb7185', // coral trace
    accentBg: 'rgba(251, 113, 133, 0.12)',
    tagline: 'Unbounded Frequency Buckets (No Aging / Stale Cache Pollution)',
    flagsCost: 'Unbounded counter + buckets',
    evictionRule: 'Evict LRU from min-freq bucket (mapped PTE A=1 only yields +1 via rmap at eviction)',
    pteCollectMode: 'rmap only',
    shadowMode: 'none',
  },
  plain_lru: {
    id: 'plain_lru',
    name: 'Plain LRU',
    shortName: 'LRU',
    family: 'Classical',
    color: '#9ca3af', // neutral steel
    accentBg: 'rgba(156, 163, 175, 0.12)',
    tagline: 'Textbook Single-List Recency (Vulnerable to One-Shot Scans)',
    flagsCost: 'Doubly-linked list + lock',
    evictionRule: 'Evict LRU tail (mapped PTE A=1 gets rmap second-chance move to MRU head)',
    pteCollectMode: 'rmap only',
    shadowMode: 'none',
  },
  mru: {
    id: 'mru',
    name: 'MRU',
    shortName: 'MRU',
    family: 'Classical',
    color: '#fb923c', // warm rust-orange
    accentBg: 'rgba(251, 146, 60, 0.12)',
    tagline: 'Most Recently Used (Shines on Cyclic Loops Larger than RAM)',
    flagsCost: 'Doubly-linked list',
    evictionRule: 'Always evict MRU head',
    pteCollectMode: 'rmap only',
    shadowMode: 'none',
  },
};

export function createAlgorithm(
  id: AlgoId,
  capacity: number,
  options?: AlgoOptions
): CacheAlgorithm {
  switch (id) {
    case 'mglru_fg_rd':
      return new MglruFgRdAlgorithm(capacity, options);
    case 'mglru_fg':
      return new MglruFgAlgorithm(capacity, options);
    case 'mglru_base':
      return new MglruBaseAlgorithm(capacity, options);
    case 'clru':
      return new ClruAlgorithm(capacity, options);
    case 'arc':
      return new ArcAlgorithm(capacity, options);
    case 'sieve':
      return new SieveAlgorithm(capacity, options);
    case 'lfu':
      return new LfuAlgorithm(capacity, options);
    case 'plain_lru':
      return new PlainLruAlgorithm(capacity, options);
    case 'mru':
      return new MruAlgorithm(capacity, options);
  }
}
