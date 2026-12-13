import type { Folio } from '../../mm';

/**
 * Classical Linux 4-List Active/Inactive LRU (`f6d850656980^`) — `struct lruvec` & `struct scan_control`.
 */

export const WORKINGSET_ANON = 0 as const;
export const WORKINGSET_FILE = 1 as const;
export type ClruType = typeof WORKINGSET_ANON | typeof WORKINGSET_FILE;

export const MAX_SWAPPINESS = 200;

export const ACTIVE_LIST: [string, string] = ['anon_active', 'file_active'];
export const INACTIVE_LIST: [string, string] = ['anon_inactive', 'file_inactive'];

export interface ClruLruState {
  type: ClruType;
  active: boolean;
  referenced: boolean;
  workingset: boolean;
}

export interface ClruShadowPayload {
  evictionAge: number;
  wasWorkingset: boolean;
}

export type ClruFolio = Folio<ClruLruState>;

export const enum FolioReferences {
  FOLIOREF_RECLAIM = 0,
  FOLIOREF_KEEP = 1,
  FOLIOREF_ACTIVATE = 2,
}

export interface ClruLruCost {
  count: number;
  lastRotated: number;
  lastIo: number;
}

/** `struct lruvec` state for Classical 4-List LRU (`mm/vmscan.c` + `mm/workingset.c`). */
export interface ClruLruvec {
  nonresidentAge: number;
  // Monotonic vmstat counters used by `prepare_scan_control()` (`mm/vmscan.c:2393-2402`)
  pgrotate: [number, number];
  workingsetActivate: [number, number];
  workingsetRestore: [number, number];
  nrVmscanWrite: number;

  // Decaying cost accumulators (`target_lruvec->cost[f]` & `refaults[f]`)
  cost: [ClruLruCost, ClruLruCost];
  lastRefaults: [number, number];
  anonScanCredit: number;

  // CLRU-private double-rmap breakdown counters (never leaked into LinuxMMModel)
  shrinkActiveRmapWalks: number;
  shrinkInactiveRmapWalks: number;
}

export interface ClruScanControl {
  anonCost: number;
  fileCost: number;
  mayDeactivateAnon: boolean;
  mayDeactivateFile: boolean;
  cacheTrimMode: boolean;
}

/** Mimics `mm/mmzone.c: lruvec_init()` — initializes Classical LRU `struct lruvec` state. */
export function createClruLruvec(): ClruLruvec {
  return {
    nonresidentAge: 0,
    pgrotate: [0, 0],
    workingsetActivate: [0, 0],
    workingsetRestore: [0, 0],
    nrVmscanWrite: 0,
    cost: [
      { count: 0, lastRotated: 0, lastIo: 0 },
      { count: 0, lastRotated: 0, lastIo: 0 },
    ],
    lastRefaults: [0, 0],
    anonScanCredit: 0,
    shrinkActiveRmapWalks: 0,
    shrinkInactiveRmapWalks: 0,
  };
}
