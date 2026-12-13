import type { LinuxMmOps, PolicyHitResult } from '../../mm';
import type { StepOutcome } from '../../types';
import {
  get_nr_gens,
  lru_gen_add_folio,
  lru_gen_del_folio,
  lru_gen_from_seq,
  lru_gen_is_old,
  lru_gen_update_size,
  lru_hist_from_seq,
  lru_refs_is_active,
  lru_refs_is_workingset,
  lru_tier_from_refs,
  lruvec_type_size,
} from './mm_inline';
import {
  AGING_PRIORITY,
  DEF_PRIORITY,
  FG_GEN_LIST,
  LRU_GEN_ANON,
  LRU_GEN_FILE,
  LRU_REF_EXEC,
  LRU_REF_FORCE,
  LRU_REF_MAPPED,
  LRU_REFS_MAX,
  LRU_REFS_PROTECTED,
  LRU_REFS_WORKINGSET,
  LRU_TIER_MAX,
  LRU_TIER_MIN,
  MAX_NR_GENS,
  MAX_NR_TIERS,
  MAX_SWAPPINESS,
  MIN_LRU_BATCH,
  MIN_NR_GENS,
  MIN_SWAPPINESS,
  SWAPPINESS_ANON_ONLY,
  type CtrlPos,
  type FgFolio,
  type FgLruvec,
  type FgPolicyState,
  type LruGenType,
} from './state';

/**
 * Linux MGLRU-FG (`29d1ecb09844`) — `mm/vmscan.c` routines, matching kernel names and flow 1:1.
 *
 * Simplified only where single-threaded simulation omits kernel concurrency plumbing:
 * - No temporary LRU isolation list (`scan_folios` + `evict_folios` operate directly on the gen list)
 * - No rmap locking, KSM, or Bloom filter
 */

/* ==================== Reference Counting & Lazy Promotion ==================== */

/**
 * Exact `mm/vmscan.c:870 folio_inc_lru_refs()` (commit `29d1ecb09844` — ZERO `lru_lock`!).
 */
export function folio_inc_lru_refs(
  lruvec: FgLruvec,
  folio: FgFolio,
  flags: number,
  mm: LinuxMmOps<FgPolicyState>,
  label = folio.label
): PolicyHitResult {
  const st = folio.lruState;
  const oldGen = st.flagGen;
  const oldRefs = st.refs;
  const maxGen = lru_gen_from_seq(lruvec.max_seq);

  let refs = oldRefs + 1;
  let gen = oldGen;
  let outcome: StepOutcome = 'hit';
  let reason = '';

  if (oldGen < 0 || (!flags && oldRefs === 0)) {
    refs = Math.min(refs, LRU_REFS_MAX);
    reason = `first ref -> refs=1 (lockless CAS)`;
  } else if (oldGen === maxGen) {
    refs = Math.min(refs, LRU_REFS_MAX);
    reason =
      refs === oldRefs
        ? `saturated refs=7 (skip cmpxchg)`
        : `newest gen refs=${refs} (lockless CAS)`;
  } else if (flags & (LRU_REF_MAPPED | LRU_REF_EXEC | LRU_REF_FORCE)) {
    if (lru_refs_is_workingset(refs) || (flags & (LRU_REF_EXEC | LRU_REF_FORCE))) {
      gen = maxGen;
    } else if (lru_gen_is_old(lruvec, st.type, oldGen)) {
      gen = (oldGen + 1) % MAX_NR_GENS;
    }
    refs = Math.min(refs, LRU_REFS_PROTECTED);
    if (gen !== oldGen) {
      outcome = 'hit_promote';
      folio.justPromoted = true;
      mm.recordPromotion(true);
      reason = `mapped/exec promote gen ${oldGen}→${gen}, refs=${refs}`;
    } else {
      reason = `mapped refs=${refs}`;
    }
  } else if (refs > LRU_REFS_MAX) {
    // LRU refs counting overflow -> bump gen, reset refs to LRU_REFS_PROTECTED (3)
    gen = (oldGen + 1) % MAX_NR_GENS;
    refs = LRU_REFS_PROTECTED;
    outcome = 'hit_overflow_promote';
    folio.justPromoted = true;
    mm.recordPromotion(true);
    reason = `OVERFLOW PROMOTE gen ${oldGen}→${gen}, refs 7→3 (lockless lazy)`;
  } else if (lru_refs_is_workingset(refs) && lru_gen_is_old(lruvec, st.type, oldGen)) {
    // Defer eviction of just-accessed workingset in expiring gen (min_seq, min_seq+1)
    gen = (oldGen + 1) % MAX_NR_GENS;
    refs = Math.min(refs, LRU_REFS_PROTECTED);
    outcome = 'hit_promote';
    folio.justPromoted = true;
    mm.recordPromotion(true);
    reason = `EXPIRING-GEN PROMOTE gen ${oldGen}→${gen}, refs ${oldRefs}→${refs} (lockless lazy)`;
  } else {
    refs = Math.min(refs, LRU_REFS_MAX);
    reason = `refs ${oldRefs}→${refs} (tier ${lru_tier_from_refs(refs)}, lockless CAS)`;
  }

  // Commit `d2795e65b728`: skip cmpxchg when flags are unchanged
  if (refs !== oldRefs || gen !== oldGen) {
    mm.folioAtomicFlagOp();
  }
  if (gen !== oldGen) {
    lru_gen_update_size(lruvec, st.type, oldGen, gen);
  }
  st.refs = refs;
  st.flagGen = gen;

  return {
    outcome,
    detail: `folio_inc_lru_refs(${label}): ${reason}`,
  };
}

/**
 * Exact `mm/vmscan.c:1040 folio_inc_lru_refs_walk()` + `walk_update_folio()` (`mm/vmscan.c:3830`):
 * Used by BOTH forward `walk_mm()` during aging AND eviction-time `lru_gen_look_around()`.
 */
export function walk_update_folio(
  lruvec: FgLruvec,
  folio: FgFolio,
  mm: LinuxMmOps<FgPolicyState>
): void {
  const st = folio.lruState;
  const maxGen = lru_gen_from_seq(lruvec.max_seq);
  const oldGen = st.flagGen;
  const oldRefs = st.refs;
  const refs = oldRefs + 1;
  const isExecFile = st.type === LRU_GEN_FILE && folio.tag === 'exec';

  let newGen = oldGen;
  let newRefs: number;

  if (oldGen >= 0 && oldGen !== maxGen) {
    newRefs = Math.min(refs, LRU_REFS_PROTECTED);
    if (lru_refs_is_workingset(refs) || isExecFile) {
      newGen = maxGen;
    } else if (lru_gen_is_old(lruvec, st.type, oldGen)) {
      newGen = (oldGen + 1) % MAX_NR_GENS;
    }
  } else {
    newRefs = Math.min(refs, LRU_REFS_MAX);
  }

  if (newRefs !== oldRefs || newGen !== oldGen) {
    mm.folioAtomicFlagOp();
  }
  if (newGen !== oldGen) {
    lru_gen_update_size(lruvec, st.type, oldGen, newGen);
    st.flagGen = newGen;
    folio.justPromoted = true;
    mm.recordPromotion(true);
  }
  st.refs = newRefs;
}

/**
 * Exact `mm/vmscan.c:1095 folio_inc_lru_refs_isolated()`:
 * Used on eviction-time RMAP check (`folio_check_references()`).
 * Returns true if caller should set `PG_active` (second PT access or file-backed exec).
 */
export function folio_inc_lru_refs_isolated(
  folio: FgFolio,
  mm: LinuxMmOps<FgPolicyState>
): boolean {
  const st = folio.lruState;
  const refs = st.refs + 1;
  const newRefs = Math.min(refs, LRU_REFS_PROTECTED);
  if (newRefs !== st.refs) {
    mm.folioAtomicFlagOp();
  }
  st.refs = newRefs;
  return lru_refs_is_workingset(refs) || (st.type === LRU_GEN_FILE && folio.tag === 'exec');
}

/* ==================== PID Controller (`ctrl_pos`) ==================== */

/** Exact `mm/vmscan.c:3499 read_ctrl_pos()` */
export function read_ctrl_pos(
  lruvec: FgLruvec,
  type: LruGenType,
  tierMin: number,
  tierMax: number,
  gain: number
): CtrlPos {
  const hist = lru_hist_from_seq(lruvec.min_seq[type]);
  let refaulted = 0;
  let total = 0;
  for (let i = tierMin; i <= tierMax; i++) {
    refaulted += lruvec.avg_refaulted[type][i] + lruvec.refaulted[type][hist][i];
    total +=
      lruvec.avg_total[type][i] +
      lruvec.protected[type][hist][i] +
      lruvec.evicted[type][hist][i];
  }
  return { refaulted, total, gain };
}

/** Exact `mm/vmscan.c:3518 reset_ctrl_pos()` (integer `/ 2` EMA carryover into `avg_total`) */
export function reset_ctrl_pos(
  lruvec: FgLruvec,
  type: LruGenType,
  carryover: boolean
): void {
  const seq = carryover ? lruvec.min_seq[type] : lruvec.max_seq + 1;
  const hist = lru_hist_from_seq(seq);
  for (let tier = 0; tier < MAX_NR_TIERS; tier++) {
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

/** Mimics `mm/vmscan.c:3554 positive_ctrl_err()` with fixed simulator `MIN_LRU_BATCH = 16`. */
export function positive_ctrl_err(sp: CtrlPos, pv: CtrlPos): boolean {
  return (
    pv.refaulted < MIN_LRU_BATCH ||
    pv.refaulted * (sp.total + MIN_LRU_BATCH) * sp.gain <=
      (sp.refaulted + 1) * pv.total * pv.gain
  );
}

/** Mimics `mm/vmscan.c:5154 get_tier_idx()` — cumulative lower tiers `[0..tier-1]` with 1:2 gain. */
export function get_tier_idx(lruvec: FgLruvec, type: LruGenType): number {
  let tier = LRU_TIER_MIN + 1;
  for (; tier <= LRU_TIER_MAX; tier++) {
    const sp = read_ctrl_pos(lruvec, type, LRU_TIER_MIN, tier - 1, 1);
    const pv = read_ctrl_pos(lruvec, type, tier, tier, 2);
    if (!positive_ctrl_err(sp, pv)) break;
  }
  lruvec.currentTierIdx[type] = tier - 1;
  return tier - 1;
}

/* ==================== Generation Promotion & Aging ==================== */

/** Exact `mm/vmscan.c:3569 __folio_inc_gen()` */
export function __folio_inc_gen(
  folio: FgFolio,
  oldGen: number
): { newGen: number; increased: boolean } {
  const st = folio.lruState;
  if (st.flagGen >= 0 && st.flagGen !== oldGen) {
    return { newGen: st.flagGen, increased: false };
  }
  const newGen = (oldGen + 1) % MAX_NR_GENS;
  st.flagGen = newGen;
  st.refs = Math.min(st.refs, LRU_REFS_WORKINGSET);
  return { newGen, increased: true };
}

/** Exact `mm/vmscan.c:3612 folio_inc_gen()` */
export function folio_inc_gen(
  lruvec: FgLruvec,
  folio: FgFolio,
  oldGen: number
): number {
  const { newGen, increased } = __folio_inc_gen(folio, oldGen);
  if (increased) {
    lru_gen_update_size(lruvec, folio.lruState.type, oldGen, newGen);
  }
  return newGen;
}

/** Exact `mm/vmscan.c:4303 lruvec_populated_min_seq()` */
export function lruvec_populated_min_seq(
  lruvec: FgLruvec,
  type: LruGenType,
  maxSeq: number,
  mm: LinuxMmOps<FgPolicyState>
): number {
  let minSeq = lruvec.min_seq[type];
  while (minSeq < maxSeq) {
    const gen = lru_gen_from_seq(minSeq);
    if (mm.listSize(FG_GEN_LIST[type][gen]) > 0) return minSeq;
    minSeq++;
  }
  return maxSeq;
}

/** Mimics `mm/vmscan.c:4229 inc_min_seq()` (called under `lruvec->lru_lock` inside `inc_max_seq()`). */
export function inc_min_seq(
  lruvec: FgLruvec,
  type: LruGenType,
  swappiness: number,
  mm: LinuxMmOps<FgPolicyState>
): void {
  const hist = lru_hist_from_seq(lruvec.min_seq[type]);
  const oldGen = lru_gen_from_seq(lruvec.min_seq[type]);
  const targetGen = (oldGen + 1) % MAX_NR_GENS;

  // Exact `mm/vmscan.c:4239-4244`: skip list walk for non-evictable types (`goto done`).
  // Incrementing `min_seq` + `max_seq` wraps `oldGen` straight into `max_seq + 1` in O(1).
  const skipWalk =
    (type === LRU_GEN_FILE && swappiness === SWAPPINESS_ANON_ONLY) ||
    (type === LRU_GEN_ANON && swappiness === MIN_SWAPPINESS);

  if (!skipWalk) {
    // Move remaining folios out of `oldGen` so the ring slot is cleanly recycled for `max_seq + 1`
    mm.listWalk(FG_GEN_LIST[type][oldGen], { direction: 'head_to_tail' }, (folio) => {
      const tier = lru_tier_from_refs(folio.lruState.refs);
      const { newGen, increased } = __folio_inc_gen(folio, oldGen);
      if (increased) {
        lru_gen_update_size(lruvec, type, oldGen, targetGen);
        folio.lruState.listGen = targetGen;
        mm.listMoveTail(folio, FG_GEN_LIST[type][targetGen]);
        lruvec.protected[type][hist][tier]++;
      } else {
        folio.lruState.listGen = newGen;
        mm.listMove(folio, FG_GEN_LIST[type][newGen]);
      }
      return true;
    });
  }

  reset_ctrl_pos(lruvec, type, true);
  lruvec.rdHooks?.onSeqAdvance(type);
  lruvec.min_seq[type]++;
}

/** Exact `mm/vmscan.c:4325 try_to_inc_min_seq()` */
export function try_to_inc_min_seq(
  lruvec: FgLruvec,
  swappiness: number,
  mm: LinuxMmOps<FgPolicyState>
): boolean {
  const seq = lruvec.max_seq - MIN_NR_GENS;
  const nextMin: [number, number] = [lruvec.min_seq[LRU_GEN_ANON], lruvec.min_seq[LRU_GEN_FILE]];
  let seqIncFlag = false;

  for (const type of [LRU_GEN_ANON, LRU_GEN_FILE] as LruGenType[]) {
    if (type === LRU_GEN_ANON && swappiness <= MIN_SWAPPINESS) continue;
    if (type === LRU_GEN_FILE && swappiness >= SWAPPINESS_ANON_ONLY) continue;

    nextMin[type] = lruvec_populated_min_seq(lruvec, type, seq + 1, mm);
    if (nextMin[type] > lruvec.min_seq[type]) {
      seqIncFlag = true;
    }
  }

  if (!seqIncFlag) return false;

  // Exact `mm/vmscan.c:4348`: keep anon and file min_seq aligned when both are evictable
  if (swappiness > MIN_SWAPPINESS && swappiness <= MAX_SWAPPINESS) {
    if (nextMin[LRU_GEN_ANON] > seq && nextMin[LRU_GEN_FILE] < seq) {
      nextMin[LRU_GEN_ANON] = seq;
    } else if (nextMin[LRU_GEN_FILE] > seq && nextMin[LRU_GEN_ANON] < seq) {
      nextMin[LRU_GEN_FILE] = seq;
    }
  }

  let advanced = false;
  for (const type of [LRU_GEN_ANON, LRU_GEN_FILE] as LruGenType[]) {
    if (type === LRU_GEN_ANON && swappiness <= MIN_SWAPPINESS) continue;
    if (type === LRU_GEN_FILE && swappiness >= SWAPPINESS_ANON_ONLY) continue;
    if (nextMin[type] <= lruvec.min_seq[type]) continue;

    // Exact `mm/vmscan.c:4358`: call `reset_ctrl_pos()` ONCE per advance (not once per skipped gen)
    reset_ctrl_pos(lruvec, type, true);
    lruvec.rdHooks?.onSeqAdvance(type);
    lruvec.min_seq[type] = nextMin[type];
    advanced = true;
  }
  return advanced;
}

/** Exact `mm/vmscan.c:4367 inc_max_seq()` (runs under `lruvec->lru_lock`) */
export function inc_max_seq(
  lruvec: FgLruvec,
  swappiness: number,
  mm: LinuxMmOps<FgPolicyState>
): void {
  mm.withLruLock(() => {
    for (const type of [LRU_GEN_ANON, LRU_GEN_FILE] as LruGenType[]) {
      if (get_nr_gens(lruvec, type) >= MAX_NR_GENS) {
        inc_min_seq(lruvec, type, swappiness, mm);
      }
    }
    for (const type of [LRU_GEN_ANON, LRU_GEN_FILE] as LruGenType[]) {
      reset_ctrl_pos(lruvec, type, false);
      lruvec.rdHooks?.onSeqAdvance(type);
    }
    lruvec.max_seq++;
  });
}

/** Exact `mm/vmscan.c:4409 try_to_inc_max_seq()` — lockless `walk_mm()` then locked `inc_max_seq()` */
export function try_to_inc_max_seq(
  lruvec: FgLruvec,
  swappiness: number,
  mm: LinuxMmOps<FgPolicyState>,
  step: number,
  reason: string
): void {
  mm.recordAgingCycle();
  mm.markAgedThisStep();
  lruvec.agedThisStep = true;
  lruvec.lastAgingStep = step;
  lruvec.lastAgingReason = reason;

  // 1. Forward Page Table Walk (`walk_mm()` -> `walk_update_folio()`, unlocked wrt `lru_lock`)
  lruvec.pteWalkedCount = mm.walkMm((folio) => walk_update_folio(lruvec, folio, mm));

  // 2. `inc_max_seq()` under `lruvec->lru_lock`
  inc_max_seq(lruvec, swappiness, mm);
}

/* ==================== Aging Heuristics & Scan Balance ==================== */

/** Mimics `mm/vmscan.c:3046 evictable_min_seq()` — minimum `min_seq` across evictable types. */
export function evictable_min_seq(
  lruvec: FgLruvec,
  swappiness: number,
  mm: LinuxMmOps<FgPolicyState>
): number {
  const hasAnon = lruvec_type_size(mm, LRU_GEN_ANON) > 0 && swappiness > MIN_SWAPPINESS;
  const hasFile = lruvec_type_size(mm, LRU_GEN_FILE) > 0 && swappiness <= MAX_SWAPPINESS;
  if (hasAnon && hasFile) {
    return Math.min(lruvec.min_seq[LRU_GEN_ANON], lruvec.min_seq[LRU_GEN_FILE]);
  }
  return hasAnon ? lruvec.min_seq[LRU_GEN_ANON] : lruvec.min_seq[LRU_GEN_FILE];
}

/** Exact `mm/vmscan.c:5384 lru_gen_imbalanced()` */
export function lru_gen_imbalanced(
  lruvec: FgLruvec,
  priority: number,
  swappiness: number,
  mm: LinuxMmOps<FgPolicyState>
): boolean {
  if (priority > AGING_PRIORITY) return false;

  const maxGen = lru_gen_from_seq(lruvec.max_seq);
  let effSw = swappiness;
  if (effSw === MIN_SWAPPINESS + 1) effSw = MIN_SWAPPINESS;
  else if (effSw === MAX_SWAPPINESS) effSw = MAX_SWAPPINESS + 1;

  let youngest = 0;
  let old = 0;
  const types: LruGenType[] = [];
  if (effSw > MIN_SWAPPINESS) types.push(LRU_GEN_ANON);
  if (effSw <= MAX_SWAPPINESS) types.push(LRU_GEN_FILE);

  for (const t of types) {
    const totalType = lruvec_type_size(mm, t);
    if (totalType === 0) continue;
    const y = Math.max(0, lruvec.nr_pages[t][maxGen]);
    youngest += y;
    old += Math.max(0, totalType - y);
  }
  return youngest > old * MAX_NR_GENS && youngest > 0;
}

/** Exact `mm/vmscan.c:5419 should_run_aging()` */
export function should_run_aging(
  lruvec: FgLruvec,
  priority: number,
  swappiness: number,
  mm: LinuxMmOps<FgPolicyState>
): boolean {
  const evMin = evictable_min_seq(lruvec, swappiness, mm);
  if (evMin + MIN_NR_GENS > lruvec.max_seq) return true;
  if (lruvec.rdHooks?.isStalled(swappiness, mm)) return true;
  if (priority === DEF_PRIORITY) return false;
  if (evMin + MIN_NR_GENS === lruvec.max_seq) return true;
  return lru_gen_imbalanced(lruvec, priority, swappiness, mm);
}

/**
 * Exact `mm/vmscan.c:5200 lru_gen_balance_scan()`:
 * Computes anon vs file scan ratio from `swappiness`, `priority`, per-type refault rate `[1..4096]`,
 * and `size_bias`, including exact `swappiness == 1` (`priority <= AGING_PRIORITY`) and
 * `swappiness == 200` (`priority < AGING_PRIORITY`) corner cases.
 */
export function lru_gen_balance_scan(
  lruvec: FgLruvec,
  priority: number,
  swappiness: number,
  mm: LinuxMmOps<FgPolicyState>
): LruGenType {
  const nrAnon = lruvec_type_size(mm, LRU_GEN_ANON);
  const nrFile = lruvec_type_size(mm, LRU_GEN_FILE);
  if (nrAnon === 0 || swappiness <= MIN_SWAPPINESS) return LRU_GEN_FILE;
  if (nrFile === 0 || swappiness >= SWAPPINESS_ANON_ONLY) return LRU_GEN_ANON;

  const refaultRate: [number, number] = [1, 1];
  for (const type of [LRU_GEN_ANON, LRU_GEN_FILE] as LruGenType[]) {
    const hist = lru_hist_from_seq(lruvec.min_seq[type]);
    let refaulted = MIN_LRU_BATCH;
    let evicted = MIN_LRU_BATCH;
    for (let tier = 0; tier < MAX_NR_TIERS; tier++) {
      refaulted += lruvec.avg_refaulted[type][tier] + lruvec.refaulted[type][hist][tier];
      evicted += lruvec.avg_total[type][tier] + lruvec.evicted[type][hist][tier];
    }
    const scaled = Math.floor((refaulted * 4096) / Math.max(1, evicted));
    refaultRate[type] = Math.max(1, Math.min(4096, scaled));
  }

  const sizeBias = Math.max(1, Math.min(swappiness, MAX_SWAPPINESS - swappiness));
  const anonWeight = nrAnon + nrFile / sizeBias;
  const fileWeight = nrFile + nrAnon / sizeBias;

  const anonFactor =
    swappiness === MIN_SWAPPINESS + 1
      ? priority <= AGING_PRIORITY
        ? refaultRate[LRU_GEN_FILE] * anonWeight
        : 0
      : swappiness * refaultRate[LRU_GEN_FILE] * anonWeight;

  const fileFactor =
    swappiness === MAX_SWAPPINESS
      ? priority < AGING_PRIORITY
        ? refaultRate[LRU_GEN_ANON] * fileWeight
        : 0
      : (MAX_SWAPPINESS - swappiness) * refaultRate[LRU_GEN_ANON] * fileWeight;

  const denom = anonFactor + fileFactor;
  if (denom <= 0) return nrFile > 0 ? LRU_GEN_FILE : LRU_GEN_ANON;
  if (anonFactor === 0) return LRU_GEN_FILE;
  if (fileFactor === 0) return LRU_GEN_ANON;

  const anonRatio = anonFactor / denom;
  lruvec.anonScanCredit += anonRatio;
  if (lruvec.anonScanCredit >= 1) {
    lruvec.anonScanCredit -= 1;
    return LRU_GEN_ANON;
  }
  return LRU_GEN_FILE;
}

/* ==================== Reclaim & Eviction (`sort_folio` / `evict_folios`) ==================== */

/**
 * Exact `mm/vmscan.c:4978 sort_folio()`:
 * Returns `true` if folio was sorted (resolved lazy promotion or protected by PID `tier > tier_idx`),
 * or `false` if eligible for eviction / RMAP check.
 */
export function sort_folio(
  lruvec: FgLruvec,
  folio: FgFolio,
  minGen: number,
  maxGen: number,
  tierIdx: number,
  mm: LinuxMmOps<FgPolicyState>
): boolean {
  const st = folio.lruState;
  const type = st.type;

  // 1. Lazily promoted (`gen != min_gen`) -> resolve physical list placement
  if (st.flagGen !== minGen) {
    st.listGen = st.flagGen;
    mm.listMove(folio, FG_GEN_LIST[type][st.flagGen]);
    return true;
  }

  // 2. Last gen left -> cannot protect further
  if (minGen === maxGen) return false;

  // 3. Protected by PID controller (`tier > tier_idx`)
  const tier = lru_tier_from_refs(st.refs);
  if (tier > tierIdx) {
    const hist = lru_hist_from_seq(lruvec.min_seq[type]);
    const nextGen = folio_inc_gen(lruvec, folio, minGen);
    st.listGen = nextGen;
    mm.listMove(folio, FG_GEN_LIST[type][nextGen]);
    lruvec.protected[type][hist][tier]++;
    mm.recordPromotion(false);
    return true;
  }

  return false;
}

/**
 * Exact `mm/vmscan.c:4467 set_initial_priority()`:
 * Scales starting reclaim priority from inactive (`!lru_refs_is_active`, commit `b8cb1ef9ec26`)
 * evictable pages, clamped to `[DEF_PRIORITY / 2, DEF_PRIORITY]`.
 */
export function set_initial_priority(
  swappiness: number,
  mm: LinuxMmOps<FgPolicyState>
): number {
  const canAnon = swappiness > MIN_SWAPPINESS;
  const canFile = swappiness <= MAX_SWAPPINESS;
  let reclaimable = 0;
  for (const f of mm.folios()) {
    if (f.lruState.type === LRU_GEN_ANON && !canAnon) continue;
    if (f.lruState.type === LRU_GEN_FILE && !canFile) continue;
    if (!lru_refs_is_active(f.lruState.refs)) {
      reclaimable++;
    }
  }
  if (reclaimable <= 0) return Math.floor(DEF_PRIORITY / 2);
  const ratio = (reclaimable * 4) / Math.max(1, mm.capacity);
  const priority = DEF_PRIORITY + Math.floor(Math.log2(ratio));
  return Math.max(Math.floor(DEF_PRIORITY / 2), Math.min(DEF_PRIORITY, priority));
}

/**
 * Composed `mm/vmscan.c:5055 scan_folios()` + `5282 evict_folios()` (single-threaded, no isolation list).
 * Acquires `lruvec->lru_lock` once per `evict_folios()` call.
 *
 * Simulation simplification:
 * - All folios are fixed 4 KiB order-0 pages (`folio_nr_pages == 1`), and each allocation
 *   under memory pressure targets evicting exactly 1 folio.
 * - Therefore we omit the kernel's batched `nr_to_scan` (`total >> priority` / `MIN_LRU_BATCH`)
 *   scan budget and simply walk eligible generations (`<= maxScanSeq`) until 1 victim is
 *   evicted or those generations drain.
 */
export function evict_folios(
  lruvec: FgLruvec,
  type: LruGenType,
  priority: number,
  swappiness: number,
  mm: LinuxMmOps<FgPolicyState>
): { victim: FgFolio | null; drained: boolean } {
  const maxScanSeq =
    priority === DEF_PRIORITY
      ? lruvec.max_seq - MIN_NR_GENS
      : priority > AGING_PRIORITY
        ? lruvec.max_seq - 1
        : lruvec.max_seq;

  // Fast check before taking `lruvec->lru_lock`: skip empty evictable gens without spinning on lock
  if (lruvec_populated_min_seq(lruvec, type, maxScanSeq + 1, mm) > maxScanSeq) {
    return { victim: null, drained: true };
  }

  let victim: FgFolio | null = null;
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
    const listId = FG_GEN_LIST[type][minGen];

    mm.listWalk(listId, { direction: 'tail_to_head' }, (folio) => {
      // 1. `sort_folio()` handles lazy promotions and PID protection
      if (sort_folio(lruvec, folio, minGen, maxGen, tierIdx, mm)) {
        return true;
      }

      // 2. Final RMAP fallback (`shrink_folio_list()` -> `folio_check_references()` + `lru_gen_look_around()`).
      //    Runs even on the last gen (`minGen === maxGen`): a young mapped folio clears `pte_young`
      //    and rotates to the head of `max_seq` for one final second chance before eviction.
      if (mm.isMapped(folio)) {
        const pteRef = mm.folioReferenced(folio, (neighbor) =>
          walk_update_folio(lruvec, neighbor, mm)
        );
        if (pteRef) {
          // `folio_inc_lru_refs_isolated()` decides `PG_active` placement hint
          const activate = folio_inc_lru_refs_isolated(folio, mm);
          // `evict_folios()` putback (`mm/vmscan.c:5349`): cap refs at LRU_REFS_WORKINGSET (2)
          folio.lruState.refs = Math.min(folio.lruState.refs, LRU_REFS_WORKINGSET);
          folio.lruState.activeHint = activate;

          // `move_folios_to_lru(&list, scanned_seq, false)`: putback at `>= min(scanned_seq + 1, max_seq)`
          lru_gen_del_folio(lruvec, folio, mm);
          lru_gen_add_folio(lruvec, folio, mm, false, scanSeq + 1);
          mm.recordPromotion(false);
          return true;
        }
      }

      // 3. Reclaim victim! (`lru_gen_eviction()` will record `evicted[hist][type][tier]` & pack shadow)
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

/**
 * Exact `mm/vmscan.c:5516 try_to_shrink_lruvec()` priority reclaim loop (`set_initial_priority .. 0`).
 */
export function try_to_shrink_lruvec(
  lruvec: FgLruvec,
  mm: LinuxMmOps<FgPolicyState>,
  step: number
): FgFolio | null {
  if (mm.residentCount === 0) return null;

  const swappiness = mm.swappiness;
  // RD extension (`lru_gen_stalled()`): break cold-tail contraction stalls promptly
  if (lruvec.rdHooks?.isStalled(swappiness, mm)) {
    lruvec.rdHooks.onStallAge();
    try_to_inc_max_seq(lruvec, swappiness, mm, step, 'rd stalled refaults (cold-tail stall)');
  }

  const initialPriority = set_initial_priority(swappiness, mm);
  // `lru_gen_prepare_scan()` -> `lru_gen_balance_scan()` selects the preferred type once per reclaim
  let preferredType = lru_gen_balance_scan(lruvec, initialPriority, swappiness, mm);
  let victim: FgFolio | null = null;
  let allowDrainedAge = swappiness > MIN_SWAPPINESS + 1 && swappiness < MAX_SWAPPINESS;

  for (let priority = initialPriority; priority >= 0 && !victim; priority--) {
    let type = preferredType;
    if (lruvec_type_size(mm, type) === 0) {
      type = type === LRU_GEN_ANON ? LRU_GEN_FILE : LRU_GEN_ANON;
    }
    // Re-evaluate corner swappiness gates (`sw == 1` at `<= AGING_PRIORITY`, `sw == 200` at `< AGING_PRIORITY`)
    if (
      (swappiness === MIN_SWAPPINESS + 1 && priority === AGING_PRIORITY) ||
      (swappiness === MAX_SWAPPINESS && priority === AGING_PRIORITY - 1)
    ) {
      type = lru_gen_balance_scan(lruvec, priority, swappiness, mm);
      preferredType = type;
    }

    const res = evict_folios(lruvec, type, priority, swappiness, mm);
    victim = res.victim;
    let drained = res.drained;

    // If preferred type drained, also check the other evictable type at this priority
    if (!victim && drained) {
      const otherType: LruGenType = type === LRU_GEN_ANON ? LRU_GEN_FILE : LRU_GEN_ANON;
      const otherAllowed =
        lruvec_type_size(mm, otherType) > 0 &&
        (otherType === LRU_GEN_FILE
          ? swappiness <= MAX_SWAPPINESS &&
            !(swappiness === MAX_SWAPPINESS && priority >= AGING_PRIORITY)
          : swappiness > MIN_SWAPPINESS &&
            !(swappiness === MIN_SWAPPINESS + 1 && priority > AGING_PRIORITY));
      if (otherAllowed) {
        const otherRes = evict_folios(lruvec, otherType, priority, swappiness, mm);
        if (otherRes.victim) {
          if (type === LRU_GEN_ANON) {
            lruvec.anonScanCredit = Math.min(2, lruvec.anonScanCredit + 0.5);
          }
          victim = otherRes.victim;
          type = otherType;
        }
        drained = drained && otherRes.drained;
      }
    }

    if (!victim || (priority <= AGING_PRIORITY && lru_gen_imbalanced(lruvec, priority, swappiness, mm))) {
      const doDrainedAge = !victim && drained && priority < DEF_PRIORITY && allowDrainedAge;
      if (doDrainedAge) allowDrainedAge = false;
      if (doDrainedAge || should_run_aging(lruvec, priority, swappiness, mm)) {
        const isStalled = !doDrainedAge && Boolean(lruvec.rdHooks?.isStalled(swappiness, mm));
        if (isStalled) lruvec.rdHooks?.onStallAge();
        const reason = doDrainedAge
          ? `drained ${type === LRU_GEN_ANON ? 'anon' : 'file'} gen (sw=${swappiness})`
          : isStalled
            ? 'rd stalled refaults (cold-tail stall)'
            : lru_gen_imbalanced(lruvec, priority, swappiness, mm)
              ? 'youngest gen imbalanced'
              : evictable_min_seq(lruvec, swappiness, mm) + MIN_NR_GENS > lruvec.max_seq
                ? 'min_seq caught up (nr_gens <= 2)'
                : `priority=${priority} aging (nr_gens=3)`;
        try_to_inc_max_seq(lruvec, swappiness, mm, step, reason);
      }
    }
  }

  if (victim) return victim;

  // Priority-0 fallback guarantee (respecting swappiness preference)
  return mm.withLruLock(() => {
    const order: LruGenType[] =
      swappiness <= MIN_SWAPPINESS ? [LRU_GEN_FILE, LRU_GEN_ANON] : [LRU_GEN_ANON, LRU_GEN_FILE];
    for (const t of order) {
      for (let s = lruvec.min_seq[t]; s <= lruvec.max_seq; s++) {
        const fb = mm.listTail(FG_GEN_LIST[t][lru_gen_from_seq(s)]);
        if (fb) {
          lru_gen_del_folio(lruvec, fb, mm);
          return fb;
        }
      }
    }
    return null;
  });
}
