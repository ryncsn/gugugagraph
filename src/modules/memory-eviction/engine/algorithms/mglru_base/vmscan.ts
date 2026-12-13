import type { LinuxMmOps } from '../../mm';
import { lru_gen_inc_refs } from './folio';
import {
  get_nr_gens,
  lru_gen_add_folio,
  lru_gen_del_folio,
  lru_gen_from_seq,
  lru_gen_is_active,
  lru_gen_update_size,
  lru_hist_from_seq,
  lru_tier_from_refs,
  lruvec_type_size,
} from './mm_inline';
import {
  BASE_AGING_PRIORITY,
  BASE_DEF_PRIORITY,
  BASE_GEN_LIST,
  BASE_LRU_GEN_ANON,
  BASE_LRU_GEN_FILE,
  BASE_LRU_REFS_MAX,
  BASE_LRU_TIER_MAX,
  BASE_LRU_TIER_MIN,
  BASE_MAX_NR_GENS,
  BASE_MAX_NR_TIERS,
  BASE_MAX_SWAPPINESS,
  BASE_MIN_LRU_BATCH,
  BASE_MIN_NR_GENS,
  BASE_MIN_SWAPPINESS,
  BASE_SWAPPINESS_ANON_ONLY,
  type BaseCtrlPos,
  type BaseFolio,
  type BaseGenType,
  type BaseLruvec,
  type BasePolicyState,
} from './state';

/**
 * Mainline Linux MGLRU (`f6d850656980^`) — `mm/vmscan.c` routines, matching upstream 1:1.
 * Completely standalone from `mglru_fg/`.
 */

/* ==================== Page Table Walk & RMAP Reference Helpers ==================== */

/**
 * Exact `f6d850656980^:mm/vmscan.c:3312 folio_update_gen()` + `3573 walk_update_folio()`:
 * Used by BOTH forward `walk_mm()` during aging AND eviction-time `lru_gen_look_around()`.
 */
export function walk_update_folio(
  lruvec: BaseLruvec,
  folio: BaseFolio,
  mm: LinuxMmOps<BasePolicyState>
): void {
  const st = folio.lruState;
  const maxGen = lru_gen_from_seq(lruvec.max_seq);
  const isExecFile = st.type === BASE_LRU_GEN_FILE && folio.tag === 'exec';

  mm.folioAtomicFlagOp();
  if (st.refs === 0 && !st.workingset && !isExecFile) {
    st.refs = 1;
    return;
  }

  if (st.flagGen !== maxGen) {
    lru_gen_update_size(lruvec, st.type, st.flagGen, maxGen);
    st.flagGen = maxGen;
    folio.justPromoted = true;
    mm.recordPromotion(true);
  }
  st.refs = 0;
  st.workingset = true;
}

/**
 * Exact `f6d850656980^:mm/vmscan.c:827 lru_gen_set_refs()`:
 * Used on eviction-time RMAP check (`folio_check_references()`).
 */
export function lru_gen_set_refs(
  folio: BaseFolio,
  mm: LinuxMmOps<BasePolicyState>
): boolean {
  const st = folio.lruState;
  if (st.refs === 0 && !st.workingset) {
    if (st.type === BASE_LRU_GEN_FILE && folio.tag === 'exec') {
      st.workingset = true;
      st.refs = 0;
      mm.folioAtomicFlagOp();
      return true;
    }
    st.refs = 1;
    mm.folioAtomicFlagOp();
    return false;
  }

  if (st.refs > 1) {
    st.workingset = true;
    st.refs = 0;
    mm.folioAtomicFlagOp();
  } else {
    lru_gen_inc_refs(folio, mm);
  }
  return true;
}

/* ==================== PID Controller (`ctrl_pos`) — 2:3 vs Tier 0 ==================== */

/** Mimics `f6d850656980^:mm/vmscan.c: read_ctrl_pos()` — reads single-tier PID state. */
export function read_ctrl_pos(
  lruvec: BaseLruvec,
  type: BaseGenType,
  tier: number,
  gain: number
): BaseCtrlPos {
  const hist = lru_hist_from_seq(lruvec.min_seq[type]);
  const refaulted = lruvec.avg_refaulted[type][tier] + lruvec.refaulted[type][hist][tier];
  const total =
    lruvec.avg_total[type][tier] +
    lruvec.protected[type][hist][tier] +
    lruvec.evicted[type][hist][tier];
  return { refaulted, total, gain };
}

/** Mimics `f6d850656980^:mm/vmscan.c: reset_ctrl_pos()` (integer `/ 2` EMA soft-decay & ring clear). */
export function reset_ctrl_pos(
  lruvec: BaseLruvec,
  type: BaseGenType,
  carryover: boolean
): void {
  const seq = carryover ? lruvec.min_seq[type] : lruvec.max_seq + 1;
  const hist = lru_hist_from_seq(seq);
  for (let tier = 0; tier < BASE_MAX_NR_TIERS; tier++) {
    if (carryover) {
      const sumRef = lruvec.avg_refaulted[type][tier] + lruvec.refaulted[type][hist][tier];
      lruvec.avg_refaulted[type][tier] = Math.floor(sumRef / 2);

      const sumTot =
        lruvec.avg_total[type][tier] +
        lruvec.protected[type][hist][tier] +
        lruvec.evicted[type][hist][tier];
      lruvec.avg_total[type][tier] = Math.floor(sumTot / 2);
    } else {
      lruvec.refaulted[type][hist][tier] = 0;
      lruvec.evicted[type][hist][tier] = 0;
      lruvec.protected[type][hist][tier] = 0;
    }
  }
}

/** Mimics `f6d850656980^:mm/vmscan.c: positive_ctrl_err()` with fixed simulator `MIN_LRU_BATCH = 16`. */
export function positive_ctrl_err(sp: BaseCtrlPos, pv: BaseCtrlPos): boolean {
  return (
    pv.refaulted < BASE_MIN_LRU_BATCH ||
    pv.refaulted * (sp.total + BASE_MIN_LRU_BATCH) * sp.gain <=
      (sp.refaulted + 1) * pv.total * pv.gain
  );
}

/** Mimics `f6d850656980^:mm/vmscan.c:4940 get_tier_idx()` — Tier 0 ONLY setpoint with 2:3 gain. */
export function get_tier_idx(lruvec: BaseLruvec, type: BaseGenType): number {
  const sp = read_ctrl_pos(lruvec, type, BASE_LRU_TIER_MIN, 2);
  let tier = BASE_LRU_TIER_MIN + 1;
  for (; tier <= BASE_LRU_TIER_MAX; tier++) {
    const pv = read_ctrl_pos(lruvec, type, tier, 3);
    if (!positive_ctrl_err(sp, pv)) break;
  }
  lruvec.currentTierIdx[type] = tier - 1;
  return tier - 1;
}

/* ==================== Generation Promotion & Aging ==================== */

/** Exact `f6d850656980^:mm/vmscan.c:3346 __folio_inc_gen()` — clears refs=0, leaving PG_workingset sticky! */
export function __folio_inc_gen(
  folio: BaseFolio,
  oldGen: number
): { newGen: number; increased: boolean } {
  const st = folio.lruState;
  if (st.flagGen >= 0 && st.flagGen !== oldGen) {
    return { newGen: st.flagGen, increased: false };
  }
  const newGen = (oldGen + 1) % BASE_MAX_NR_GENS;
  st.flagGen = newGen;
  st.refs = 0; // Mainline clears refs=0 while PG_workingset stays sticky!
  return { newGen, increased: true };
}

/** Mimics `f6d850656980^:mm/vmscan.c: folio_inc_gen()`. */
export function folio_inc_gen(
  lruvec: BaseLruvec,
  folio: BaseFolio,
  oldGen: number
): number {
  const { newGen, increased } = __folio_inc_gen(folio, oldGen);
  if (increased) {
    lru_gen_update_size(lruvec, folio.lruState.type, oldGen, newGen);
  }
  return newGen;
}

/** Mimics `f6d850656980^:mm/vmscan.c: lruvec_populated_min_seq()`. */
export function lruvec_populated_min_seq(
  lruvec: BaseLruvec,
  type: BaseGenType,
  maxSeq: number,
  mm: LinuxMmOps<BasePolicyState>
): number {
  let minSeq = lruvec.min_seq[type];
  while (minSeq < maxSeq) {
    const gen = lru_gen_from_seq(minSeq);
    if (mm.listSize(BASE_GEN_LIST[type][gen]) > 0) return minSeq;
    minSeq++;
  }
  return maxSeq;
}

/** Mimics `f6d850656980^:mm/vmscan.c:3970 inc_min_seq()`. */
export function inc_min_seq(
  lruvec: BaseLruvec,
  type: BaseGenType,
  swappiness: number,
  mm: LinuxMmOps<BasePolicyState>
): void {
  const hist = lru_hist_from_seq(lruvec.min_seq[type]);
  const oldGen = lru_gen_from_seq(lruvec.min_seq[type]);
  const targetGen = (oldGen + 1) % BASE_MAX_NR_GENS;

  // Exact `mm/vmscan.c: inc_min_seq()`: skip list walk for non-evictable types (`goto done`).
  // Incrementing `min_seq` + `max_seq` wraps `oldGen` straight into `max_seq + 1` in O(1).
  const skipWalk =
    (type === BASE_LRU_GEN_FILE && swappiness === BASE_SWAPPINESS_ANON_ONLY) ||
    (type === BASE_LRU_GEN_ANON && swappiness === BASE_MIN_SWAPPINESS);

  if (!skipWalk) {
    mm.listWalk(BASE_GEN_LIST[type][oldGen], { direction: 'head_to_tail' }, (folio) => {
      const st = folio.lruState;
      const refs = st.refs;
      const workingset = st.workingset;
      const tier = lru_tier_from_refs(refs, workingset);
      const wasLazyMax = refs === BASE_LRU_REFS_MAX && workingset;

      const { newGen, increased } = __folio_inc_gen(folio, oldGen);
      if (increased) {
        lru_gen_update_size(lruvec, type, oldGen, targetGen);
        st.listGen = targetGen;
        mm.listMoveTail(folio, BASE_GEN_LIST[type][targetGen]);
        if (!wasLazyMax) {
          lruvec.protected[type][hist][tier]++;
        }
      } else {
        st.listGen = newGen;
        mm.listMove(folio, BASE_GEN_LIST[type][newGen]);
      }
      return true;
    });
  }

  reset_ctrl_pos(lruvec, type, true);
  lruvec.min_seq[type]++;
}

/** Mimics `f6d850656980^:mm/vmscan.c: try_to_inc_min_seq()`. */
export function try_to_inc_min_seq(
  lruvec: BaseLruvec,
  swappiness: number,
  mm: LinuxMmOps<BasePolicyState>
): boolean {
  const seq = lruvec.max_seq - BASE_MIN_NR_GENS;
  const nextMin: [number, number] = [
    lruvec.min_seq[BASE_LRU_GEN_ANON],
    lruvec.min_seq[BASE_LRU_GEN_FILE],
  ];
  let seqIncFlag = false;

  for (const type of [BASE_LRU_GEN_ANON, BASE_LRU_GEN_FILE] as BaseGenType[]) {
    if (type === BASE_LRU_GEN_ANON && swappiness <= BASE_MIN_SWAPPINESS) continue;
    if (type === BASE_LRU_GEN_FILE && swappiness >= BASE_SWAPPINESS_ANON_ONLY) continue;

    nextMin[type] = lruvec_populated_min_seq(lruvec, type, seq + 1, mm);
    if (nextMin[type] > lruvec.min_seq[type]) {
      seqIncFlag = true;
    }
  }

  if (!seqIncFlag) return false;

  // Exact `f6d850656980^:mm/vmscan.c:4062`: keep anon and file min_seq aligned when both evictable
  if (swappiness > BASE_MIN_SWAPPINESS && swappiness <= BASE_MAX_SWAPPINESS) {
    if (nextMin[BASE_LRU_GEN_ANON] > seq && nextMin[BASE_LRU_GEN_FILE] < seq) {
      nextMin[BASE_LRU_GEN_ANON] = seq;
    } else if (nextMin[BASE_LRU_GEN_FILE] > seq && nextMin[BASE_LRU_GEN_ANON] < seq) {
      nextMin[BASE_LRU_GEN_FILE] = seq;
    }
  }

  let advanced = false;
  for (const type of [BASE_LRU_GEN_ANON, BASE_LRU_GEN_FILE] as BaseGenType[]) {
    if (type === BASE_LRU_GEN_ANON && swappiness <= BASE_MIN_SWAPPINESS) continue;
    if (type === BASE_LRU_GEN_FILE && swappiness >= BASE_SWAPPINESS_ANON_ONLY) continue;
    if (nextMin[type] <= lruvec.min_seq[type]) continue;

    // Exact `mm/vmscan.c:4073`: call `reset_ctrl_pos()` ONCE per advance (not once per skipped gen)
    reset_ctrl_pos(lruvec, type, true);
    lruvec.min_seq[type] = nextMin[type];
    advanced = true;
  }
  return advanced;
}

/** Mimics `f6d850656980^:mm/vmscan.c: inc_max_seq()`. */
export function inc_max_seq(
  lruvec: BaseLruvec,
  swappiness: number,
  mm: LinuxMmOps<BasePolicyState>
): void {
  mm.withLruLock(() => {
    for (const type of [BASE_LRU_GEN_ANON, BASE_LRU_GEN_FILE] as BaseGenType[]) {
      if (get_nr_gens(lruvec, type) >= BASE_MAX_NR_GENS) {
        inc_min_seq(lruvec, type, swappiness, mm);
      }
    }
    for (const type of [BASE_LRU_GEN_ANON, BASE_LRU_GEN_FILE] as BaseGenType[]) {
      reset_ctrl_pos(lruvec, type, false);
    }
    lruvec.max_seq++;
  });
}

/** Mimics `f6d850656980^:mm/vmscan.c: try_to_inc_max_seq()`. */
export function try_to_inc_max_seq(
  lruvec: BaseLruvec,
  swappiness: number,
  mm: LinuxMmOps<BasePolicyState>,
  step: number,
  reason: string
): void {
  mm.recordAgingCycle();
  mm.markAgedThisStep();
  lruvec.agedThisStep = true;
  lruvec.lastAgingStep = step;
  lruvec.lastAgingReason = reason;

  lruvec.pteWalkedCount = mm.walkMm((folio) => walk_update_folio(lruvec, folio, mm));

  inc_max_seq(lruvec, swappiness, mm);
}

/* ==================== Aging Heuristics & Scan Balance ==================== */

/** Mimics `f6d850656980^:mm/vmscan.c: evictable_min_seq()`. */
export function evictable_min_seq(
  lruvec: BaseLruvec,
  swappiness: number,
  mm: LinuxMmOps<BasePolicyState>
): number {
  const hasAnon = lruvec_type_size(mm, BASE_LRU_GEN_ANON) > 0 && swappiness > BASE_MIN_SWAPPINESS;
  const hasFile =
    lruvec_type_size(mm, BASE_LRU_GEN_FILE) > 0 && swappiness <= BASE_MAX_SWAPPINESS;
  if (hasAnon && hasFile) {
    return Math.min(lruvec.min_seq[BASE_LRU_GEN_ANON], lruvec.min_seq[BASE_LRU_GEN_FILE]);
  }
  return hasAnon ? lruvec.min_seq[BASE_LRU_GEN_ANON] : lruvec.min_seq[BASE_LRU_GEN_FILE];
}

/** Mimics `f6d850656980^:mm/vmscan.c: lru_gen_imbalanced()`. */
export function lru_gen_imbalanced(
  lruvec: BaseLruvec,
  priority: number,
  swappiness: number,
  mm: LinuxMmOps<BasePolicyState>
): boolean {
  if (priority > BASE_AGING_PRIORITY) return false;

  const maxGen = lru_gen_from_seq(lruvec.max_seq);
  let effSw = swappiness;
  if (effSw === BASE_MIN_SWAPPINESS + 1) effSw = BASE_MIN_SWAPPINESS;
  else if (effSw === BASE_MAX_SWAPPINESS) effSw = BASE_MAX_SWAPPINESS + 1;

  let youngest = 0;
  let old = 0;
  const types: BaseGenType[] = [];
  if (effSw > BASE_MIN_SWAPPINESS) types.push(BASE_LRU_GEN_ANON);
  if (effSw <= BASE_MAX_SWAPPINESS) types.push(BASE_LRU_GEN_FILE);

  for (const t of types) {
    const totalType = lruvec_type_size(mm, t);
    if (totalType === 0) continue;
    const y = Math.max(0, lruvec.nr_pages[t][maxGen]);
    youngest += y;
    old += Math.max(0, totalType - y);
  }
  return youngest > old * BASE_MAX_NR_GENS && youngest > 0;
}

/** Mimics `f6d850656980^:mm/vmscan.c: should_run_aging()`. */
export function should_run_aging(
  lruvec: BaseLruvec,
  priority: number,
  swappiness: number,
  mm: LinuxMmOps<BasePolicyState>
): boolean {
  const evMin = evictable_min_seq(lruvec, swappiness, mm);
  if (evMin + BASE_MIN_NR_GENS > lruvec.max_seq) return true;
  if (priority === BASE_DEF_PRIORITY) return false;
  if (evMin + BASE_MIN_NR_GENS === lruvec.max_seq) return true;
  return lru_gen_imbalanced(lruvec, priority, swappiness, mm);
}

/** Mimics `f6d850656980^:mm/vmscan.c: lru_gen_balance_scan()`. */
export function lru_gen_balance_scan(
  lruvec: BaseLruvec,
  priority: number,
  swappiness: number,
  mm: LinuxMmOps<BasePolicyState>
): BaseGenType {
  const nrAnon = lruvec_type_size(mm, BASE_LRU_GEN_ANON);
  const nrFile = lruvec_type_size(mm, BASE_LRU_GEN_FILE);
  if (nrAnon === 0 || swappiness <= BASE_MIN_SWAPPINESS) return BASE_LRU_GEN_FILE;
  if (nrFile === 0 || swappiness >= BASE_SWAPPINESS_ANON_ONLY) return BASE_LRU_GEN_ANON;

  const refaultRate: [number, number] = [1, 1];
  for (const type of [BASE_LRU_GEN_ANON, BASE_LRU_GEN_FILE] as BaseGenType[]) {
    const hist = lru_hist_from_seq(lruvec.min_seq[type]);
    let refaulted = BASE_MIN_LRU_BATCH;
    let evicted = BASE_MIN_LRU_BATCH;
    for (let tier = 0; tier < BASE_MAX_NR_TIERS; tier++) {
      refaulted += lruvec.avg_refaulted[type][tier] + lruvec.refaulted[type][hist][tier];
      evicted += lruvec.avg_total[type][tier] + lruvec.evicted[type][hist][tier];
    }
    const scaled = Math.floor((refaulted * 4096) / Math.max(1, evicted));
    refaultRate[type] = Math.max(1, Math.min(4096, scaled));
  }

  const sizeBias = Math.max(1, Math.min(swappiness, BASE_MAX_SWAPPINESS - swappiness));
  const anonWeight = nrAnon + nrFile / sizeBias;
  const fileWeight = nrFile + nrAnon / sizeBias;

  const anonFactor =
    swappiness === BASE_MIN_SWAPPINESS + 1
      ? priority <= BASE_AGING_PRIORITY
        ? refaultRate[BASE_LRU_GEN_FILE] * anonWeight
        : 0
      : swappiness * refaultRate[BASE_LRU_GEN_FILE] * anonWeight;

  const fileFactor =
    swappiness === BASE_MAX_SWAPPINESS
      ? priority < BASE_AGING_PRIORITY
        ? refaultRate[BASE_LRU_GEN_ANON] * fileWeight
        : 0
      : (BASE_MAX_SWAPPINESS - swappiness) * refaultRate[BASE_LRU_GEN_ANON] * fileWeight;

  const denom = anonFactor + fileFactor;
  if (denom <= 0) return nrFile > 0 ? BASE_LRU_GEN_FILE : BASE_LRU_GEN_ANON;
  if (anonFactor === 0) return BASE_LRU_GEN_FILE;
  if (fileFactor === 0) return BASE_LRU_GEN_ANON;

  const anonRatio = anonFactor / denom;
  lruvec.anonScanCredit += anonRatio;
  if (lruvec.anonScanCredit >= 1) {
    lruvec.anonScanCredit -= 1;
    return BASE_LRU_GEN_ANON;
  }
  return BASE_LRU_GEN_FILE;
}

/* ==================== Reclaim & Eviction (`sort_folio` / `evict_folios`) ==================== */

/** Exact `f6d850656980^:mm/vmscan.c:4757 sort_folio()` */
export function sort_folio(
  lruvec: BaseLruvec,
  folio: BaseFolio,
  minGen: number,
  maxGen: number,
  tierIdx: number,
  mm: LinuxMmOps<BasePolicyState>
): boolean {
  const st = folio.lruState;
  const type = st.type;

  if (st.flagGen !== minGen) {
    st.listGen = st.flagGen;
    mm.listMove(folio, BASE_GEN_LIST[type][st.flagGen]);
    return true;
  }

  if (minGen === maxGen) return false;

  const tier = lru_tier_from_refs(st.refs, st.workingset);
  const lazyMaxProtect = st.refs === BASE_LRU_REFS_MAX && st.workingset;
  if (tier > tierIdx || lazyMaxProtect) {
    const nextGen = folio_inc_gen(lruvec, folio, minGen);
    st.listGen = nextGen;
    mm.listMove(folio, BASE_GEN_LIST[type][nextGen]);
    if (!lazyMaxProtect) {
      const hist = lru_hist_from_seq(lruvec.min_seq[type]);
      lruvec.protected[type][hist][tier]++;
    }
    mm.recordPromotion(false);
    return true;
  }

  return false;
}

/**
 * Exact `f6d850656980^:mm/vmscan.c:4240 set_initial_priority()`:
 * Scales starting reclaim priority from inactive (`!lru_gen_is_active`) evictable pages,
 * clamped to `[DEF_PRIORITY / 2, DEF_PRIORITY]`.
 */
export function set_initial_priority(
  lruvec: BaseLruvec,
  swappiness: number,
  mm: LinuxMmOps<BasePolicyState>
): number {
  const canAnon = swappiness > BASE_MIN_SWAPPINESS;
  const canFile = swappiness <= BASE_MAX_SWAPPINESS;
  let reclaimable = 0;
  for (const f of mm.folios()) {
    if (f.lruState.type === BASE_LRU_GEN_ANON && !canAnon) continue;
    if (f.lruState.type === BASE_LRU_GEN_FILE && !canFile) continue;
    if (!lru_gen_is_active(lruvec, f.lruState.flagGen)) {
      reclaimable++;
    }
  }
  if (reclaimable <= 0) return Math.floor(BASE_DEF_PRIORITY / 2);
  const ratio = (reclaimable * 4) / Math.max(1, mm.capacity);
  const priority = BASE_DEF_PRIORITY + Math.floor(Math.log2(ratio));
  return Math.max(Math.floor(BASE_DEF_PRIORITY / 2), Math.min(BASE_DEF_PRIORITY, priority));
}

/**
 * Composed `f6d850656980^:mm/vmscan.c:4841 scan_folios()` + `5067 evict_folios()`.
 *
 * Simulation simplification:
 * - All folios are fixed 4 KiB order-0 pages (`folio_nr_pages == 1`), and each allocation
 *   under memory pressure targets evicting exactly 1 folio.
 * - Therefore we omit the kernel's batched `nr_to_scan` (`total >> priority` / `MIN_LRU_BATCH`)
 *   scan budget and simply walk eligible generations (`<= maxScanSeq`) until 1 victim is
 *   evicted or those generations drain.
 */
export function evict_folios(
  lruvec: BaseLruvec,
  type: BaseGenType,
  priority: number,
  swappiness: number,
  mm: LinuxMmOps<BasePolicyState>
): { victim: BaseFolio | null; drained: boolean } {
  const maxScanSeq =
    priority === BASE_DEF_PRIORITY
      ? lruvec.max_seq - BASE_MIN_NR_GENS
      : priority > BASE_AGING_PRIORITY
        ? lruvec.max_seq - 1
        : lruvec.max_seq;

  if (lruvec_populated_min_seq(lruvec, type, maxScanSeq + 1, mm) > maxScanSeq) {
    return { victim: null, drained: true };
  }

  let victim: BaseFolio | null = null;
  let drained = false;

  mm.withLruLock(() => {
    try_to_inc_min_seq(lruvec, swappiness, mm);

    const scanSeq = lruvec_populated_min_seq(lruvec, type, maxScanSeq + 1, mm);
    if (scanSeq > maxScanSeq) {
      drained = true;
      return;
    }

    const tierIdx = get_tier_idx(lruvec, type);
    const minGen = lru_gen_from_seq(scanSeq);
    const maxGen = lru_gen_from_seq(lruvec.max_seq);
    const listId = BASE_GEN_LIST[type][minGen];

    mm.listWalk(listId, { direction: 'tail_to_head' }, (folio) => {
      if (sort_folio(lruvec, folio, minGen, maxGen, tierIdx, mm)) {
        return true;
      }

      // Final RMAP fallback (`shrink_folio_list()` -> `folio_check_references()` + `lru_gen_look_around()`).
      // Runs even on the last gen (`minGen === maxGen`): a young mapped folio clears `pte_young`
      // and rotates to the head of `max_seq` for one final second chance before eviction.
      if (mm.isMapped(folio)) {
        const pteRef = mm.folioReferenced(folio, (neighbor) =>
          walk_update_folio(lruvec, neighbor, mm)
        );
        if (pteRef) {
          const activate = lru_gen_set_refs(folio, mm);
          // Upstream `evict_folios()` putback (`mm/vmscan.c:5135`) always clears `refs = 0`!
          folio.lruState.refs = 0;
          folio.lruState.activeHint = activate;

          lru_gen_del_folio(lruvec, folio, mm);
          lru_gen_add_folio(lruvec, folio, mm, false, scanSeq + 1);
          mm.recordPromotion(false);
          return true;
        }
      }

      lru_gen_del_folio(lruvec, folio, mm);
      victim = folio;
      return false;
    });

    try_to_inc_min_seq(lruvec, swappiness, mm);
    if (!victim && lruvec_populated_min_seq(lruvec, type, maxScanSeq + 1, mm) > maxScanSeq) {
      drained = true;
    }
  });

  return { victim, drained };
}

/** Mimics `f6d850656980^:mm/vmscan.c: try_to_shrink_lruvec()` priority reclaim loop. */
export function try_to_shrink_lruvec(
  lruvec: BaseLruvec,
  mm: LinuxMmOps<BasePolicyState>,
  step: number
): BaseFolio | null {
  if (mm.residentCount === 0) return null;

  const swappiness = mm.swappiness;
  const initialPriority = set_initial_priority(lruvec, swappiness, mm);
  let preferredType = lru_gen_balance_scan(lruvec, initialPriority, swappiness, mm);
  let victim: BaseFolio | null = null;
  let allowDrainedAge = swappiness > BASE_MIN_SWAPPINESS + 1 && swappiness < BASE_MAX_SWAPPINESS;

  for (let priority = initialPriority; priority >= 0 && !victim; priority--) {
    let type = preferredType;
    if (lruvec_type_size(mm, type) === 0) {
      type = type === BASE_LRU_GEN_ANON ? BASE_LRU_GEN_FILE : BASE_LRU_GEN_ANON;
    }
    if (
      (swappiness === BASE_MIN_SWAPPINESS + 1 && priority === BASE_AGING_PRIORITY) ||
      (swappiness === BASE_MAX_SWAPPINESS && priority === BASE_AGING_PRIORITY - 1)
    ) {
      type = lru_gen_balance_scan(lruvec, priority, swappiness, mm);
      preferredType = type;
    }

    const res = evict_folios(lruvec, type, priority, swappiness, mm);
    victim = res.victim;
    let drained = res.drained;

    if (!victim && drained) {
      const otherType: BaseGenType =
        type === BASE_LRU_GEN_ANON ? BASE_LRU_GEN_FILE : BASE_LRU_GEN_ANON;
      const otherAllowed =
        lruvec_type_size(mm, otherType) > 0 &&
        (otherType === BASE_LRU_GEN_FILE
          ? swappiness <= BASE_MAX_SWAPPINESS &&
            !(swappiness === BASE_MAX_SWAPPINESS && priority >= BASE_AGING_PRIORITY)
          : swappiness > BASE_MIN_SWAPPINESS &&
            !(swappiness === BASE_MIN_SWAPPINESS + 1 && priority > BASE_AGING_PRIORITY));
      if (otherAllowed) {
        const otherRes = evict_folios(lruvec, otherType, priority, swappiness, mm);
        if (otherRes.victim) {
          if (type === BASE_LRU_GEN_ANON) {
            lruvec.anonScanCredit = Math.min(2, lruvec.anonScanCredit + 0.5);
          }
          victim = otherRes.victim;
          type = otherType;
        }
        drained = drained && otherRes.drained;
      }
    }

    if (!victim || (priority <= BASE_AGING_PRIORITY && lru_gen_imbalanced(lruvec, priority, swappiness, mm))) {
      const doDrainedAge = !victim && drained && priority < BASE_DEF_PRIORITY && allowDrainedAge;
      if (doDrainedAge) allowDrainedAge = false;
      if (doDrainedAge || should_run_aging(lruvec, priority, swappiness, mm)) {
        const reason = doDrainedAge
          ? `drained ${type === BASE_LRU_GEN_ANON ? 'anon' : 'file'} gen (sw=${swappiness})`
          : lru_gen_imbalanced(lruvec, priority, swappiness, mm)
            ? 'youngest gen imbalanced'
            : evictable_min_seq(lruvec, swappiness, mm) + BASE_MIN_NR_GENS > lruvec.max_seq
              ? 'min_seq caught up (nr_gens <= 2)'
              : `priority=${priority} aging (nr_gens=3)`;
        try_to_inc_max_seq(lruvec, swappiness, mm, step, reason);
      }
    }
  }

  if (victim) return victim;

  return mm.withLruLock(() => {
    const order: BaseGenType[] =
      swappiness <= BASE_MIN_SWAPPINESS
        ? [BASE_LRU_GEN_FILE, BASE_LRU_GEN_ANON]
        : [BASE_LRU_GEN_ANON, BASE_LRU_GEN_FILE];
    for (const t of order) {
      for (let s = lruvec.min_seq[t]; s <= lruvec.max_seq; s++) {
        const fb = mm.listTail(BASE_GEN_LIST[t][lru_gen_from_seq(s)]);
        if (fb) {
          lru_gen_del_folio(lruvec, fb, mm);
          return fb;
        }
      }
    }
    return null;
  });
}
