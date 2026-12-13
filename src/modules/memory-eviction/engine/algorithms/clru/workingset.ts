import type { LinuxMmOps, ShadowEntry } from '../../mm';
import {
  ACTIVE_LIST,
  INACTIVE_LIST,
  WORKINGSET_ANON,
  WORKINGSET_FILE,
  type ClruFolio,
  type ClruLruState,
  type ClruLruvec,
  type ClruShadowPayload,
} from './state';

/**
 * Classical Linux LRU (`f6d850656980^`) — `mm/workingset.c` routines:
 * - `workingset_age_nonresident()`
 * - `workingset_eviction()`
 * - `workingset_test_recent()`
 * - `workingset_refault()`
 * - `workingset_activation()`
 */

/** Exact `mm/workingset.c: workingset_age_nonresident()` */
export function workingset_age_nonresident(lruvec: ClruLruvec, nrPages = 1): void {
  lruvec.nonresidentAge += nrPages;
}

/**
 * Exact `mm/workingset.c:395 workingset_eviction()`:
 * Reads `nonresident_age` BEFORE incrementing it via `workingset_age_nonresident()`,
 * and packs `folio_test_workingset(folio)` into the XArray shadow entry.
 */
export function workingset_eviction(lruvec: ClruLruvec, folio: ClruFolio): ClruShadowPayload {
  const evictionAge = lruvec.nonresidentAge;
  workingset_age_nonresident(lruvec, 1);
  return {
    evictionAge,
    wasWorkingset: folio.lruState.workingset,
  };
}

/** Exact `mm/workingset.c:430 workingset_test_recent()` */
export function workingset_test_recent(
  lruvec: ClruLruvec,
  shadow: ClruShadowPayload,
  file: boolean,
  mm: LinuxMmOps<ClruLruState>
): boolean {
  const refaultDistance = lruvec.nonresidentAge - shadow.evictionAge;

  let workingsetSize = mm.listSize(ACTIVE_LIST[WORKINGSET_FILE]);
  if (!file) {
    workingsetSize += mm.listSize(INACTIVE_LIST[WORKINGSET_FILE]);
  }
  if (mm.swappiness > 0) {
    workingsetSize += mm.listSize(ACTIVE_LIST[WORKINGSET_ANON]);
    if (file) {
      workingsetSize += mm.listSize(INACTIVE_LIST[WORKINGSET_ANON]);
    }
  }

  return refaultDistance <= workingsetSize;
}

/**
 * Exact `mm/workingset.c:548 workingset_refault()`:
 * Activates a recently-evicted folio, advances `nonresident_age`, increments
 * `WORKINGSET_ACTIVATE[type]`, and restores `PG_workingset` + `WORKINGSET_RESTORE[type]`
 * ONLY if the folio was previously active (`wasWorkingset`).
 */
export function workingset_refault(
  lruvec: ClruLruvec,
  folio: ClruFolio,
  shadow: ShadowEntry<ClruShadowPayload> | undefined,
  mm: LinuxMmOps<ClruLruState>
): boolean {
  if (!shadow) return false;
  const type = folio.lruState.type;
  const isFile = type === WORKINGSET_FILE;

  if (!workingset_test_recent(lruvec, shadow.payload, isFile, mm)) {
    return false;
  }

  folio.lruState.active = true;
  workingset_age_nonresident(lruvec, 1);
  lruvec.workingsetActivate[type]++;
  mm.recordRefault();

  if (shadow.payload.wasWorkingset) {
    folio.lruState.workingset = true;
    lruvec.workingsetRestore[type]++;
  }

  return true;
}

/** Exact `mm/workingset.c:597 workingset_activation()` */
export function workingset_activation(lruvec: ClruLruvec): void {
  workingset_age_nonresident(lruvec, 1);
}
