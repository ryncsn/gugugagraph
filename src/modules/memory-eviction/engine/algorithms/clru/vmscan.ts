import type { LinuxMmOps } from '../../mm';
import {
  ACTIVE_LIST,
  FolioReferences,
  INACTIVE_LIST,
  MAX_SWAPPINESS,
  WORKINGSET_ANON,
  WORKINGSET_FILE,
  type ClruFolio,
  type ClruLruState,
  type ClruLruvec,
  type ClruScanControl,
  type ClruType,
} from './state';
import { workingset_age_nonresident } from './workingset';

/**
 * Classical Linux 4-List Active/Inactive LRU (`f6d850656980^`) — `mm/vmscan.c` routines:
 * - `folio_check_references()`
 * - `inactive_is_low()`
 * - `prepare_scan_control()`
 * - `calculate_pressure_balance()`
 * - `get_scan_count()` (reclaim type selector)
 * - `shrink_active_list()` (RMAP Walk #1 + `PGREFILL`)
 * - `shrink_inactive_list()` (RMAP Walk #2 + `PGSCAN`)
 * - `shrink_lruvec()`
 */

/** Mimics `mm/vmscan.c: lruvec_lru_size()` — combined Active + Inactive resident count for a type. */
export function lruvec_type_size(mm: LinuxMmOps<ClruLruState>, type: ClruType): number {
  return mm.listSize(ACTIVE_LIST[type]) + mm.listSize(INACTIVE_LIST[type]);
}

/** Exact `mm/vmscan.c:2325 inactive_is_low()` (`inactive_ratio = 1` for `< 1GB`) */
export function inactive_is_low(mm: LinuxMmOps<ClruLruState>, type: ClruType): boolean {
  return mm.listSize(INACTIVE_LIST[type]) < mm.listSize(ACTIVE_LIST[type]);
}

/**
 * Exact `mm/vmscan.c:2351 prepare_scan_control()`:
 * - Updates decaying `cost[f]` from monotonic `PGROTATE` + `WORKINGSET_RESTORE` (+ `NR_VMSCAN_WRITE` for anon).
 * - Halves both costs while `anon_cost + file_cost > lrusize / 4`.
 * - Sets `may_deactivate` from refaults OR `inactive_is_low()`, and sets `cache_trim_mode`.
 */
export function prepare_scan_control(
  lruvec: ClruLruvec,
  mm: LinuxMmOps<ClruLruState>
): ClruScanControl {
  const ioWeight = Math.max(4, Math.floor(mm.capacity / 8)); // scaled SWAP_CLUSTER_MAX

  for (const f of [WORKINGSET_ANON, WORKINGSET_FILE] as ClruType[]) {
    const cost = lruvec.cost[f];
    const rotated = lruvec.pgrotate[f];
    const io =
      lruvec.workingsetRestore[f] + (f === WORKINGSET_ANON ? lruvec.nrVmscanWrite : 0);

    const nrRotated = rotated - cost.lastRotated;
    const nrIo = io - cost.lastIo;

    cost.count += nrIo * ioWeight + nrRotated;
    cost.lastRotated = rotated;
    cost.lastIo = io;
  }

  const lrusize =
    lruvec_type_size(mm, WORKINGSET_ANON) + lruvec_type_size(mm, WORKINGSET_FILE);
  const maxCost = Math.max(4, Math.floor(lrusize / 4));
  while (lruvec.cost[WORKINGSET_ANON].count + lruvec.cost[WORKINGSET_FILE].count > maxCost) {
    lruvec.cost[WORKINGSET_ANON].count = Math.floor(lruvec.cost[WORKINGSET_ANON].count / 2);
    lruvec.cost[WORKINGSET_FILE].count = Math.floor(lruvec.cost[WORKINGSET_FILE].count / 2);
  }

  const anonRefaults = lruvec.workingsetActivate[WORKINGSET_ANON];
  const mayDeactivateAnon =
    anonRefaults !== lruvec.lastRefaults[WORKINGSET_ANON] ||
    inactive_is_low(mm, WORKINGSET_ANON);
  lruvec.lastRefaults[WORKINGSET_ANON] = anonRefaults;

  const fileRefaults = lruvec.workingsetActivate[WORKINGSET_FILE];
  const mayDeactivateFile =
    fileRefaults !== lruvec.lastRefaults[WORKINGSET_FILE] ||
    inactive_is_low(mm, WORKINGSET_FILE);
  lruvec.lastRefaults[WORKINGSET_FILE] = fileRefaults;

  const inactiveFile = mm.listSize(INACTIVE_LIST[WORKINGSET_FILE]);
  const cacheTrimMode =
    inactiveFile >= Math.max(4, Math.floor(mm.capacity / 8)) &&
    !mayDeactivateFile &&
    mm.swappiness < MAX_SWAPPINESS;

  return {
    anonCost: lruvec.cost[WORKINGSET_ANON].count,
    fileCost: lruvec.cost[WORKINGSET_FILE].count,
    mayDeactivateAnon,
    mayDeactivateFile,
    cacheTrimMode,
  };
}

/** Exact `mm/vmscan.c:2515 calculate_pressure_balance()` */
export function calculate_pressure_balance(
  sc: ClruScanControl,
  swappiness: number
): { anonFraction: number; fileFraction: number } {
  const totalRaw = sc.anonCost + sc.fileCost;
  const anonCost = totalRaw + sc.anonCost;
  const fileCost = totalRaw + sc.fileCost;
  const totalCost = anonCost + fileCost;

  const ap = (swappiness * (totalCost + 1)) / (anonCost + 1);
  const fp = ((MAX_SWAPPINESS - swappiness) * (totalCost + 1)) / (fileCost + 1);
  return { anonFraction: ap, fileFraction: fp };
}

/** Exact `mm/vmscan.c:2621 get_scan_count()` proportional type selection for 1-page reclaim */
export function get_scan_count(
  lruvec: ClruLruvec,
  sc: ClruScanControl,
  mm: LinuxMmOps<ClruLruState>
): ClruType {
  const anonSize = lruvec_type_size(mm, WORKINGSET_ANON);
  const fileSize = lruvec_type_size(mm, WORKINGSET_FILE);
  if (anonSize === 0) return WORKINGSET_FILE;
  if (fileSize === 0) return WORKINGSET_ANON;
  if (mm.swappiness <= 0) return WORKINGSET_FILE;
  if (mm.swappiness >= MAX_SWAPPINESS) return WORKINGSET_ANON;
  if (sc.cacheTrimMode) return WORKINGSET_FILE;

  const { anonFraction, fileFraction } = calculate_pressure_balance(sc, mm.swappiness);
  const anonScan = anonFraction * anonSize;
  const fileScan = fileFraction * fileSize;
  const denom = anonScan + fileScan;
  if (denom <= 0) return WORKINGSET_FILE;

  const anonRatio = anonScan / denom;
  lruvec.anonScanCredit += anonRatio;
  if (lruvec.anonScanCredit >= 1) {
    lruvec.anonScanCredit -= 1;
    return WORKINGSET_ANON;
  }
  return WORKINGSET_FILE;
}

/** Exact `mm/vmscan.c:858 folio_check_references()` (non-MGLRU path) */
export function folio_check_references(
  lruvec: ClruLruvec,
  folio: ClruFolio,
  mm: LinuxMmOps<ClruLruState>
): FolioReferences {
  const st = folio.lruState;
  if (mm.isMapped(folio)) {
    lruvec.shrinkInactiveRmapWalks++;
  }
  const referencedPtes = mm.folioReferenced(folio);
  const referencedFolio = st.referenced;
  st.referenced = false;

  if (referencedPtes) {
    st.referenced = true;
    if (referencedFolio) {
      return FolioReferences.FOLIOREF_ACTIVATE;
    }
    // Activate file-backed executable folios after first usage
    if (st.type === WORKINGSET_FILE && folio.tag === 'exec') {
      return FolioReferences.FOLIOREF_ACTIVATE;
    }
    return FolioReferences.FOLIOREF_KEEP;
  }

  return FolioReferences.FOLIOREF_RECLAIM;
}

/**
 * Exact `mm/vmscan.c:2136 shrink_active_list()` — cluster-batched `PGREFILL` walk + RMAP Walk #1
 * on Active tail under a single `lruvec->lru_lock`.
 */
export function shrink_active_list(
  lruvec: ClruLruvec,
  type: ClruType,
  mm: LinuxMmOps<ClruLruState>,
  forceCluster = false
): void {
  const batchLimit = Math.max(2, Math.floor(mm.capacity / 16));
  let deactivated = 0;

  mm.listWalk(
    ACTIVE_LIST[type],
    { direction: 'tail_to_head', isRefill: true, maxSteps: batchLimit },
    (folio) => {
      if (mm.isMapped(folio)) {
        lruvec.shrinkActiveRmapWalks++;
      }
      const pteRef = mm.folioReferenced(folio);
      if (pteRef && type === WORKINGSET_FILE && folio.tag === 'exec') {
        mm.listMove(folio, ACTIVE_LIST[type]);
        lruvec.pgrotate[type]++;
        // Exact `mm/vmscan.c:2212 move_folios_to_lru(&l_active)`: active putback ages nonresident
        workingset_age_nonresident(lruvec, 1);
        return mm.listSize(ACTIVE_LIST[type]) > 0;
      }

      folio.lruState.active = false;
      folio.lruState.workingset = true;
      mm.listMove(folio, INACTIVE_LIST[type]);
      deactivated++;
      return (
        mm.listSize(ACTIVE_LIST[type]) > 0 &&
        (inactive_is_low(mm, type) ||
          (forceCluster ? deactivated < batchLimit : deactivated < Math.min(2, batchLimit)))
      );
    }
  );
}

/**
 * Exact `mm/vmscan.c: shrink_inactive_list()` + `shrink_folio_list()` (single-threaded, no isolation list).
 */
export function shrink_inactive_list(
  lruvec: ClruLruvec,
  type: ClruType,
  mm: LinuxMmOps<ClruLruState>
): ClruFolio | null {
  let victim: ClruFolio | null = null;

  mm.listWalk(INACTIVE_LIST[type], { direction: 'tail_to_head' }, (folio) => {
    const references = folio_check_references(lruvec, folio, mm);
    switch (references) {
      case FolioReferences.FOLIOREF_ACTIVATE: {
        folio.lruState.active = true;
        folio.justPromoted = true;
        mm.listMove(folio, ACTIVE_LIST[type]);
        mm.recordPromotion(false);
        lruvec.pgrotate[type]++; // Exact `mm/vmscan.c:2110 PGROTATE_ANON + file`
        workingset_age_nonresident(lruvec, 1); // `move_folios_to_lru()`
        return !inactive_is_low(mm, type);
      }
      case FolioReferences.FOLIOREF_KEEP: {
        mm.listMove(folio, INACTIVE_LIST[type]);
        lruvec.pgrotate[type]++; // Exact `mm/vmscan.c:2110 PGROTATE_ANON + file`
        return true;
      }
      case FolioReferences.FOLIOREF_RECLAIM: {
        mm.listDel(folio);
        if (type === WORKINGSET_ANON) {
          lruvec.nrVmscanWrite++;
        }
        victim = folio;
        return false;
      }
    }
  });

  return victim;
}

/** Exact `mm/vmscan.c:6283 shrink_lruvec()` (Classical 4-List LRU path) */
export function shrink_lruvec(
  lruvec: ClruLruvec,
  mm: LinuxMmOps<ClruLruState>
): ClruFolio | null {
  if (mm.residentCount === 0) return null;

  const sc = prepare_scan_control(lruvec, mm);
  let type = get_scan_count(lruvec, sc, mm);
  let victim: ClruFolio | null = null;
  let guard = 0;

  while (!victim && guard++ < mm.capacity * 6 + 16) {
    if (lruvec_type_size(mm, type) === 0) {
      type = type === WORKINGSET_ANON ? WORKINGSET_FILE : WORKINGSET_ANON;
    }

    const mayDeactivate =
      type === WORKINGSET_ANON ? sc.mayDeactivateAnon : sc.mayDeactivateFile;
    if (
      mm.listSize(INACTIVE_LIST[type]) === 0 ||
      mayDeactivate ||
      inactive_is_low(mm, type)
    ) {
      if (mm.listSize(ACTIVE_LIST[type]) > 0) {
        shrink_active_list(lruvec, type, mm, mayDeactivate);
        if (type === WORKINGSET_ANON) sc.mayDeactivateAnon = false;
        else sc.mayDeactivateFile = false;
        if (mm.listSize(INACTIVE_LIST[type]) === 0) continue;
      }
    }

    if (mm.listSize(INACTIVE_LIST[type]) === 0) continue;

    victim = shrink_inactive_list(lruvec, type, mm);
  }

  if (victim) return victim;

  for (const t of [type, (type === WORKINGSET_ANON ? WORKINGSET_FILE : WORKINGSET_ANON) as ClruType]) {
    const fb = mm.listTail(INACTIVE_LIST[t]) ?? mm.listTail(ACTIVE_LIST[t]);
    if (fb) {
      mm.listDel(fb);
      if (t === WORKINGSET_ANON) lruvec.nrVmscanWrite++;
      return fb;
    }
  }
  return null;
}
