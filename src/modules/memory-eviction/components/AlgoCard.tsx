import { ALGO_META } from '../engine/algorithms';
import type {
  AlgoRunnerState,
  ArcSnapshot,
  ClruSnapshot,
  LfuSnapshot,
  LinearSnapshot,
  MglruBaseSnapshot,
  MglruFgRdSnapshot,
  MglruFgSnapshot,
  MglruFolioSnapshot,
  SieveSnapshot,
} from '../engine/types';
import { GenericPageTile, MglruBaseFolioTile, MglruFgFolioTile } from './FolioTile';

interface AlgoCardProps {
  state: AlgoRunnerState;
  baselineHitRate?: number;
  selectedFolioId?: number | null;
  compact?: boolean;
  onSelectFolio?: (
    folio: MglruFolioSnapshot,
    algoId: 'mglru_fg_rd' | 'mglru_fg' | 'mglru_base'
  ) => void;
}

export function AlgoCard({
  state,
  baselineHitRate,
  selectedFolioId,
  compact = false,
  onSelectFolio,
}: AlgoCardProps) {
  const meta = ALGO_META[state.id];
  const { metrics, visual, lastEvent } = state;
  const isMglru =
    visual.kind === 'mglru_fg_rd' || visual.kind === 'mglru_fg' || visual.kind === 'mglru_base';
  const agedNow = isMglru && visual.agedThisStep;

  const deltaVsBase =
    baselineHitRate !== undefined && metrics.accesses > 0
      ? (metrics.hitRate - baselineHitRate) * 100
      : null;

  return (
    <div
      className={`k-panel flex flex-col overflow-hidden transition-colors ${
        agedNow ? 'animate-aging-flash border-[#4ade80]' : ''
      }`}
    >
      {/* Top Instrument Header */}
      <div className="k-panel-bar flex items-start justify-between gap-3 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <span
            className="mt-0.5 inline-block h-3.5 w-1 shrink-0"
            style={{ backgroundColor: meta.color }}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5 font-mono">
              <h3 className="text-xs font-bold uppercase tracking-wide text-[#e2e2dc]">
                {meta.name}
              </h3>
              <span className="border border-[#2a2f37] bg-[#0a0c0e] px-1 py-0 text-[9px] uppercase text-[#7a818c]">
                {meta.family}
              </span>
              <span
                title={
                  meta.pteCollectMode === 'walk_mm + rmap'
                    ? 'LinuxMMModel hook: proactively sweeps mapped PTE A-bits via walk_mm() during aging (+ rmap fallback)'
                    : 'LinuxMMModel hook: no PT walker — mapped PTE A=1 hits are observed ONLY at eviction via rmap (folio_referenced)'
                }
                className={`border px-1 py-0 text-[9px] ${
                  meta.pteCollectMode === 'walk_mm + rmap'
                    ? 'border-[#4ade80]/40 bg-[#0d1810] text-[#4ade80]'
                    : 'border-[#f59e0b]/35 bg-[#16120a] text-[#f59e0b]'
                }`}
              >
                {meta.pteCollectMode === 'walk_mm + rmap' ? 'PT:walk_mm' : 'PT:rmap'}
              </span>
              <span
                title={
                  meta.shadowMode === 'XArray'
                    ? 'LinuxMMModel hook: packs & restores non-resident workingset shadows in XArray (i_pages)'
                    : meta.shadowMode === 'B1/B2 ghost'
                      ? 'LinuxMMModel hook: discards XArray shadows; tracks own B1/B2 ghost lists'
                      : 'LinuxMMModel hook: discards XArray shadow entries on eviction'
                }
                className={`border px-1 py-0 text-[9px] ${
                  meta.shadowMode === 'XArray'
                    ? 'border-[#38bdf8]/35 bg-[#0a131a] text-[#38bdf8]'
                    : meta.shadowMode === 'B1/B2 ghost'
                      ? 'border-[#c084fc]/35 bg-[#16101f] text-[#c084fc]'
                      : 'border-[#262b33] bg-[#0a0c0e] text-[#636a74]'
                }`}
              >
                SHD:{meta.shadowMode === 'XArray' ? 'XArray' : meta.shadowMode === 'B1/B2 ghost' ? 'B1/B2' : 'off'}
              </span>
              {agedNow && (
                <span className="bg-[#4ade80] px-1.5 py-0 text-[9px] font-bold text-[#08090a]">
                  AGE_SWEEP
                </span>
              )}
            </div>
            <p className="font-prose mt-0.5 text-[11px] text-[#848a94]">{meta.tagline}</p>
          </div>
        </div>

        {/* Right KPI Block */}
        <div className="shrink-0 text-right font-mono tabular-nums">
          <div className="flex items-baseline justify-end gap-1.5">
            <span className="text-lg font-bold leading-none" style={{ color: meta.color }}>
              {(metrics.hitRate * 100).toFixed(1)}%
            </span>
            {deltaVsBase !== null && state.id !== 'plain_lru' && (
              <span
                className={`text-[10px] font-semibold ${
                  deltaVsBase > 0.05
                    ? 'text-[#4ade80]'
                    : deltaVsBase < -0.05
                      ? 'text-[#ef4444]'
                      : 'text-[#636a74]'
                }`}
              >
                {deltaVsBase >= 0 ? '+' : ''}
                {deltaVsBase.toFixed(1)}pp
              </span>
            )}
          </div>
          <div className="mt-0.5 text-[10px] text-[#737a85]">
            io={metrics.misses} iops={metrics.effectiveIops} r64=
            {(metrics.rollingHitRate * 100).toFixed(0)}%
          </div>
        </div>
      </div>

      {/* /proc/vmstat + perf lock Sub-Metrics Bar */}
      <div className="grid grid-cols-5 divide-x divide-[#1c2026] border-b border-[#1c2026] bg-[#0b0d0f] font-mono text-[10px] tabular-nums">
        <div className="flex items-center justify-between px-2 py-1">
          <span className="text-[#5e6570]">NR_ACT</span>
          <span className="font-semibold text-[#f97316]">
            {(metrics.activeRatio * 100).toFixed(0)}%
          </span>
        </div>
        <div className="flex items-center justify-between px-2 py-1">
          <span className="text-[#5e6570]">PROMO</span>
          <span className="font-semibold text-[#4ade80]">{metrics.promotions}</span>
        </div>
        <div className="flex items-center justify-between px-2 py-1">
          <span className="text-[#5e6570]">REFLT</span>
          <span className="font-semibold text-[#f59e0b]">{metrics.refaults}</span>
        </div>
        <div
          className="flex items-center justify-between px-2 py-1"
          title={`pgscan=${metrics.scanned} | pgrefill=${metrics.refilled} | pt_scan=${metrics.ptScans} (score ×1)`}
        >
          <span className="text-[#5e6570]">
            {metrics.refilled > 0 ? 'SCAN+RF' : 'PGSCAN'}
          </span>
          <span className="font-semibold text-[#b8bec8]">
            {metrics.scanned + metrics.refilled}
          </span>
        </div>
        <div
          className="flex items-center justify-between px-2 py-1"
          title={`LinuxMMModel Cost Score = scan(×1) + rmap(×10) + lru_lock(×10) = ${metrics.costScore} (${metrics.costPerOp.toFixed(1)}/op)`}
        >
          <span className="text-[#5e6570]">COST</span>
          <span
            className={`font-semibold ${
              metrics.costPerOp <= 6
                ? 'text-[#4ade80]'
                : metrics.costPerOp <= 14
                  ? 'text-[#f59e0b]'
                  : 'text-[#ef4444]'
            }`}
          >
            {metrics.costScore}
          </span>
        </div>
      </div>

      {/* Cost Score Counter Breakdown Bar (scan×1 + rmap×10 + lru_lock×10) */}
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 border-b border-[#1c2026] bg-[#0a0c0f] px-2.5 py-1 font-mono text-[9.5px] tabular-nums text-[#7a818c]">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span>
            scan<span className="text-[#525862]">(×1)</span>=
            <span className="text-[#38bdf8]">
              {metrics.scanned + metrics.refilled + metrics.ptScans}
            </span>{' '}
            <span className="text-[#5a616c]">
              [pg:{metrics.scanned}
              {metrics.refilled > 0 ? ` rf:${metrics.refilled}` : ''}
              {metrics.ptScans > 0 ? ` pt:${metrics.ptScans}` : ''}]
            </span>
          </span>
          <span className="text-[#272c34]">│</span>
          <span>
            rmap<span className="text-[#525862]">(×10)</span>=
            <span className="text-[#c084fc]">{metrics.rmapWalks}</span>
          </span>
          <span className="text-[#272c34]">│</span>
          <span>
            lru_lock<span className="text-[#525862]">(×10)</span>=
            <span className="text-[#f59e0b]">{metrics.lockAcquires}</span>{' '}
            <span
              className={
                metrics.hitLockAcquires === 0 ? 'text-[#4ade80]/80' : 'text-[#ef4444]/85'
              }
            >
              (hit:{metrics.hitLockAcquires})
            </span>
          </span>
        </div>
        <span className="text-[#5e6570]">
          cas=<span className="text-[#9ca3af]">{metrics.atomicOps}</span>
        </span>
      </div>

      {/* Simulated Page Table + RMAP / Lookaround + Anon/File Eviction Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1c2026] bg-[#090b0d] px-2.5 py-1 font-mono text-[9.5px] tabular-nums text-[#7a818c]">
        <div className="flex flex-wrap items-center gap-2">
          <span>
            PT:{' '}
            <span className="text-[#c8cdd5]">
              {metrics.pmdCount}pmd/{metrics.mappedPtes}pte
            </span>
          </span>
          {metrics.youngPtes > 0 && (
            <span className="text-[#4ade80]">({metrics.youngPtes} A=1)</span>
          )}
          {(metrics.anonResident > 0 || metrics.anonEvictions > 0) && (
            <>
              <span className="text-[#272c34]">│</span>
              <span title="Resident split: File page cache vs Anonymous memory">
                res:<span className="text-[#38bdf8]">F{metrics.fileResident}</span>/
                <span className="text-[#c084fc]">A{metrics.anonResident}</span>
              </span>
              <span className="text-[#272c34]">│</span>
              <span title="Eviction split: File cache evictions vs Anon swap-outs (pswpout)">
                evict:<span className="text-[#38bdf8]">F{metrics.fileEvictions}</span>/
                <span className="text-[#c084fc]">swap:{metrics.anonEvictions}</span>
              </span>
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {meta.pteCollectMode === 'walk_mm + rmap' ? (
            <>
              <span>
                walk_mm=<span className="text-[#4ade80]">{metrics.ptWalkYoung}</span>
              </span>
              <span className="text-[#272c34]">│</span>
              <span title="lru_gen_look_around(): free PMD sibling promotions under same PTL (0 extra rmap)">
                lookaround=<span className="text-[#38bdf8]">+{metrics.lookaroundHits}</span>
              </span>
              <span className="text-[#272c34]">│</span>
              <span>
                rmap=<span className="text-[#aeb4be]">{metrics.rmapWalks}</span>
              </span>
            </>
          ) : visual.kind === 'clru' ? (
            <span title="CLRU Double RMAP Pass: shrink_active_list() demotion + shrink_inactive_list() reclaim (tracked inside ClruPolicy)">
              rmap=<span className="text-[#f59e0b]">{metrics.rmapWalks}</span>{' '}
              <span className="text-[#666d78]">
                (act:{visual.shrinkActiveRmapWalks} + inact:{visual.shrinkInactiveRmapWalks})
              </span>
            </span>
          ) : (
            <span title="No forward PT walker: mapped PTE A=1 hits are observed only at eviction via rmap">
              rmap=<span className="text-[#f59e0b]">{metrics.rmapWalks}</span>{' '}
              <span className="text-[#5e6570]">(evict-only)</span>
            </span>
          )}
        </div>
      </div>

      {/* Bespoke Internal Data Structure */}
      <div className="flex-1 p-2.5">
        {visual.kind === 'mglru_fg' || visual.kind === 'mglru_fg_rd' ? (
          <MglruFgInternals
            snap={visual}
            selectedFolioId={selectedFolioId}
            compact={compact}
            dense={metrics.activeCount + metrics.inactiveCount > 40}
            onSelectFolio={(f) => onSelectFolio?.(f, visual.kind)}
          />
        ) : visual.kind === 'mglru_base' ? (
          <MglruBaseInternals
            snap={visual}
            selectedFolioId={selectedFolioId}
            compact={compact}
            dense={metrics.activeCount + metrics.inactiveCount > 40}
            onSelectFolio={(f) => onSelectFolio?.(f, 'mglru_base')}
          />
        ) : visual.kind === 'clru' ? (
          <ClruInternals
            snap={visual}
            compact={compact}
            dense={metrics.activeCount + metrics.inactiveCount > 40}
          />
        ) : visual.kind === 'arc' ? (
          <ArcInternals snap={visual} dense={visual.capacity > 40} />
        ) : visual.kind === 'sieve' ? (
          <SieveInternals snap={visual} dense={visual.entries.length > 40} />
        ) : visual.kind === 'lfu' ? (
          <LfuInternals snap={visual} dense={metrics.activeCount + metrics.inactiveCount > 40} />
        ) : (
          <LinearInternals
            snap={visual as LinearSnapshot}
            dense={(visual as LinearSnapshot).entries.length > 40}
          />
        )}
      </div>

      {/* Single-line kernel trace footer */}
      <div className="flex items-center justify-between gap-2 border-t border-[#1c2026] bg-[#08090a] px-2.5 py-1 font-mono text-[10px]">
        <div className="flex min-w-0 items-center gap-1.5 truncate">
          <span
            className={`shrink-0 font-bold ${
              !lastEvent
                ? 'text-[#4b515b]'
                : lastEvent.outcome === 'miss' || lastEvent.outcome === 'refault'
                  ? 'text-[#ef4444]'
                  : lastEvent.outcome === 'hit_promote' ||
                      lastEvent.outcome === 'hit_overflow_promote'
                    ? 'text-[#f59e0b]'
                    : 'text-[#4ade80]'
            }`}
          >
            &gt;
          </span>
          <span className="truncate text-[#b8bec8]">
            {lastEvent ? lastEvent.detail : 'idle — press [SPC] or [.]'}
          </span>
        </div>
        <span className="shrink-0 text-[9px] text-[#555b65]">{meta.flagsCost}</span>
      </div>
    </div>
  );
}

/* =========================== SHARED MGLRU GENERATION LANE =========================== */

function MglruTypeColumn({
  variant,
  lruKind,
  showDualLists,
  minSeqForType,
  maxSeq,
  gens,
  pid,
  count,
  selectedFolioId,
  compact,
  dense,
  onSelectFolio,
}: {
  variant: 'fg' | 'base';
  lruKind: 'FILE' | 'ANON';
  showDualLists: boolean;
  minSeqForType: number;
  maxSeq: number;
  gens: MglruFgSnapshot['fileGenerations'];
  pid: MglruFgSnapshot['pid'];
  count: number;
  selectedFolioId?: number | null;
  compact: boolean;
  dense: boolean;
  onSelectFolio?: (folio: MglruFolioSnapshot) => void;
}) {
  const orderedGens = [...gens].reverse();
  const isAnon = lruKind === 'ANON';
  const isFg = variant === 'fg';
  const fileAccentHdr = isFg
    ? 'border-[#4ade80]/30 bg-[#0b140e] text-[#86efac]'
    : 'border-[#38bdf8]/35 bg-[#0a131a] text-[#7dd3fc]';
  const fileAccentPid = isFg
    ? 'border-[#4ade80]/50 bg-[#0d1911] text-[#86efac]'
    : 'border-[#38bdf8]/50 bg-[#0b1620] text-[#7dd3fc]';

  return (
    <div className="flex flex-col gap-1">
      {showDualLists && (
        <div
          className={`flex items-center justify-between border px-2 py-0.5 font-mono text-[9.5px] tabular-nums ${
            isAnon ? 'border-[#c084fc]/35 bg-[#130d19] text-[#d8b4fe]' : fileAccentHdr
          }`}
        >
          <span className="font-bold">
            LRU_GEN_{lruKind} <span className="font-normal text-[#8c929b]">({count}p)</span>
          </span>
          <span className="text-[9px] text-[#9ca3af]">
            min_seq[{lruKind}]={minSeqForType}..{maxSeq} · pid:
            <span className="ml-0.5 font-semibold text-[#f59e0b]">
              {pid.tierIdx >= 3 ? 'off' : `T>${pid.tierIdx}`}
            </span>
          </span>
        </div>
      )}

      {orderedGens.map((g) => {
        const isOldest = g.seq === minSeqForType;
        const isNewest = g.seq === maxSeq;
        const laneStyle = isOldest
          ? 'border-[#ef4444]/40 bg-[#180d0e]'
          : isFg
            ? g.isExpiring
              ? 'border-[#f59e0b]/25 bg-[#14110c]'
              : isNewest
                ? isAnon
                  ? 'border-[#c084fc]/30 bg-[#120d17]'
                  : 'border-[#4ade80]/30 bg-[#0d140f]'
                : 'border-[#20242b] bg-[#0b0d10]'
            : g.isBaseActiveWindow
              ? isAnon
                ? 'border-[#c084fc]/35 bg-[#130d19]'
                : 'border-[#38bdf8]/35 bg-[#0a131a]'
              : 'border-[#20242b] bg-[#0b0d10]';

        const genBadgeStyle = isOldest
          ? 'bg-[#ef4444]/20 text-[#fca5a5]'
          : (isFg ? isNewest : g.isBaseActiveWindow)
            ? isAnon
              ? 'bg-[#c084fc]/20 text-[#d8b4fe]'
              : isFg
                ? 'bg-[#4ade80]/20 text-[#4ade80]'
                : 'bg-[#38bdf8]/20 text-[#38bdf8]'
            : 'bg-[#1c2026] text-[#aeb4be]';

        return (
          <div key={`${lruKind}-${g.seq}`} className={`border px-2 py-1.5 ${laneStyle}`}>
            <div className="mb-1 flex items-center justify-between font-mono text-[10px]">
              <div className="flex items-center gap-1.5">
                <span className={`px-1 py-0 text-[9px] font-bold ${genBadgeStyle}`}>
                  gen[{g.genIdx}]
                </span>
                <span className="text-[#7a818c] tabular-nums">
                  seq={g.seq}
                  {isFg && (
                    <span className="ml-1 text-[#4ade80]/70">(L+{g.ageFromOldest * 5})</span>
                  )}
                </span>
                {isNewest && (
                  <span
                    className={`text-[9px] uppercase ${isFg ? 'text-[#4ade80]/90' : 'text-[#38bdf8]/90'}`}
                  >
                    :: max_seq
                  </span>
                )}
                {isOldest && (
                  <span className="text-[9px] uppercase text-[#f87171]">
                    :: min_seq &lt;- evict
                  </span>
                )}
                {isFg && !isOldest && g.isExpiring && (
                  <span className="text-[9px] text-[#f59e0b]/85">:: expiring</span>
                )}
                {!isFg && g.isBaseActiveWindow && (
                  <span className="border border-[#38bdf8]/45 bg-[#38bdf8]/10 px-1 text-[8px] font-semibold text-[#7dd3fc]">
                    ACT_WIN
                  </span>
                )}
              </div>
              <span className="text-[10px] text-[#666d78] tabular-nums">{g.folios.length}p</span>
            </div>

            {g.folios.length === 0 ? (
              <div className="py-0.5 font-mono text-[10px] text-[#454b54]">(empty)</div>
            ) : (
              <div className={`flex flex-wrap ${dense ? 'gap-[3px]' : 'gap-1'}`}>
                {g.folios.map((folio) =>
                  isFg ? (
                    <MglruFgFolioTile
                      key={folio.pageId}
                      folio={folio}
                      compact={compact}
                      dense={dense}
                      selected={selectedFolioId === folio.pageId}
                      onSelect={onSelectFolio}
                    />
                  ) : (
                    <MglruBaseFolioTile
                      key={folio.pageId}
                      folio={folio}
                      compact={compact}
                      dense={dense}
                      selected={selectedFolioId === folio.pageId}
                      onSelect={onSelectFolio}
                    />
                  )
                )}
              </div>
            )}
          </div>
        );
      })}

      {/* 4-Tier PID Row */}
      <div className="grid grid-cols-4 gap-1 font-mono text-[9px] tabular-nums">
        {[0, 1, 2, 3].map((t) => {
          const isProtected = t > pid.tierIdx;
          return (
            <div
              key={`${lruKind}-t${t}`}
              className={`flex items-center justify-between border px-1.5 py-0.5 ${
                isProtected
                  ? isAnon
                    ? 'border-[#c084fc]/50 bg-[#150e1c] text-[#d8b4fe]'
                    : fileAccentPid
                  : 'border-[#1b1f25] bg-[#08090a] text-[#666d78]'
              }`}
            >
              <span className="font-semibold">
                T{t}
                {!isFg && t === 3 ? '(W)' : ''}
              </span>
              <span>
                r={pid.refaultedByTier[t]}/e={pid.evictedByTier[t]}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* =========================== MGLRU-FG / MGLRU-FGRD =========================== */

function MglruFgInternals({
  snap,
  selectedFolioId,
  compact,
  dense,
  onSelectFolio,
}: {
  snap: MglruFgSnapshot | MglruFgRdSnapshot;
  selectedFolioId?: number | null;
  compact: boolean;
  dense: boolean;
  onSelectFolio?: (folio: MglruFolioSnapshot) => void;
}) {
  const showDualLists = snap.anonCount > 0;
  const rdStats = snap.kind === 'mglru_fg_rd' ? snap.rd : null;

  return (
    <div className="flex flex-col gap-1.5">
      {/* /sys/kernel/debug/lru_gen (FG) header strip */}
      <div className="k-inset flex flex-wrap items-center justify-between gap-2 px-2 py-1 font-mono text-[10px] tabular-nums">
        <div className="flex flex-wrap items-center gap-2 text-[#8c929b]">
          {showDualLists ? (
            <>
              <span>
                file=<span className="font-semibold text-[#4ade80]">[{snap.minSeqFile}..{snap.maxSeq}]</span>
              </span>
              <span className="text-[#2c313a]">│</span>
              <span>
                anon=<span className="font-semibold text-[#c084fc]">[{snap.minSeqAnon}..{snap.maxSeq}]</span>
              </span>
            </>
          ) : (
            <>
              <span>
                seq=<span className="font-semibold text-[#4ade80]">[{snap.minSeqFile}..{snap.maxSeq}]</span>
              </span>
              <span className="text-[#2c313a]">│</span>
              <span>
                pid(1:2):{' '}
                <span className="font-semibold text-[#f59e0b]">
                  {snap.pid.tierIdx >= 3 ? 'off(T>3)' : `T>${snap.pid.tierIdx}`}
                </span>
              </span>
            </>
          )}
          <span className="text-[#2c313a]">│</span>
          <span>
            lazy_prom=<span className="font-semibold text-[#4ade80]">{snap.lazyPromotedCount}</span>
          </span>
          <span className="text-[#2c313a]">│</span>
          <span>
            shadow=<span className="text-[#d4d4cc]">{snap.shadowCount}</span>
          </span>
        </div>

        <span className="text-[9.5px] text-[#4ade80]/80">
          {rdStats
            ? 'RD 2-tier cold-tail + stalled-refault aging'
            : showDualLists
              ? 'separate FILE & ANON rings · shared max_seq'
              : 'lockless cmpxchg · logical +5/gen · active := refs>=3'}
        </span>
      </div>

      {/* MGLRU-FG-RD Eviction-Timestamp Refault Distance Strip */}
      {rdStats && (
        <div className="flex flex-wrap items-center justify-between gap-2 border border-[#bef264]/30 bg-[#10160a] px-2 py-1 font-mono text-[9.5px] tabular-nums text-[#a3b18a]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-bold text-[#bef264]">RD</span>
            <span title="lruvec->evictions: monotonic eviction-only counter (never bumped on activation)">
              evict_ts=<span className="text-[#e2e2dc]">{rdStats.evictions}</span>
            </span>
            <span className="text-[#2c3425]">│</span>
            <span title="Matched competing cold-tail size (FILE + ANON when swap enabled)">
              tail=<span className="text-[#fde047]">{rdStats.tailSize}p</span>
              {showDualLists ? (
                <span className="text-[#c084fc]">+A{rdStats.anonTailSize}p</span>
              ) : null}
            </span>
            <span className="text-[#2c3425]">│</span>
            <span title="Full PG_active activations (distance < tail/2 OR refs >= 2, no fault gate)">
              act=<span className="font-semibold text-[#bef264]">{rdStats.rdActivations}</span>
            </span>
            <span className="text-[#2c3425]">│</span>
            <span title="Outer-tail gentle refs restores (tail/2 <= distance < tail with refs=1; climbs 1 gen without leapfrogging)">
              rst=<span className="text-[#fde047]">{rdStats.rdGentleRestores}</span>
            </span>
            <span className="text-[#2c3425]">│</span>
            <span title="Blocked in-RAM refaults (tail <= d <= total) & aging cycles triggered by lru_gen_stalled()">
              stall_age=<span className="text-[#f59e0b]">{rdStats.rdThrashAges}</span>
              <span className="text-[#6c7563]"> (win:{rdStats.rdStalledCount})</span>
            </span>
            <span className="text-[#2c3425]">│</span>
            <span title="Stale shadows rejected (!recent && distance > total)">
              stale_drop=<span className="text-[#f87171]">{rdStats.rdStaleRejected}</span>
            </span>
          </div>
          {rdStats.lastRefaultDistance !== null && rdStats.lastRefaultTail !== null && (
            <span className="text-[9px]">
              last:{' '}
              <span
                className={
                  rdStats.lastRefaultActivated
                    ? 'font-semibold text-[#bef264]'
                    : rdStats.lastRefaultRestored
                      ? 'font-semibold text-[#fde047]'
                      : 'text-[#8c929b]'
                }
              >
                d={rdStats.lastRefaultDistance}
                {rdStats.lastRefaultActivated
                  ? ' [ACT]'
                  : rdStats.lastRefaultRestored
                    ? ' [RST]'
                    : ' >=t'}
                ({rdStats.lastRefaultTail})
              </span>
            </span>
          )}
        </div>
      )}

      <MglruGenGrid
        variant="fg"
        snap={snap}
        selectedFolioId={selectedFolioId}
        compact={compact}
        dense={dense}
        onSelectFolio={onSelectFolio}
      />
    </div>
  );
}

/* =========================== MAINLINE MGLRU (LINUX 7.4) =========================== */

function MglruBaseInternals({
  snap,
  selectedFolioId,
  compact,
  dense,
  onSelectFolio,
}: {
  snap: MglruBaseSnapshot;
  selectedFolioId?: number | null;
  compact: boolean;
  dense: boolean;
  onSelectFolio?: (folio: MglruFolioSnapshot) => void;
}) {
  const showDualLists = snap.anonCount > 0;

  return (
    <div className="flex flex-col gap-1.5">
      {/* Mainline MGLRU header strip (eviction-time 2:3 PID + sticky PG_workingset) */}
      <div className="k-inset flex flex-wrap items-center justify-between gap-2 px-2 py-1 font-mono text-[10px] tabular-nums">
        <div className="flex flex-wrap items-center gap-2 text-[#8c929b]">
          {showDualLists ? (
            <>
              <span>
                file=<span className="font-semibold text-[#38bdf8]">[{snap.minSeqFile}..{snap.maxSeq}]</span>
              </span>
              <span className="text-[#2c313a]">│</span>
              <span>
                anon=<span className="font-semibold text-[#c084fc]">[{snap.minSeqAnon}..{snap.maxSeq}]</span>
              </span>
            </>
          ) : (
            <>
              <span>
                seq=<span className="font-semibold text-[#38bdf8]">[{snap.minSeqFile}..{snap.maxSeq}]</span>
              </span>
              <span className="text-[#2c313a]">│</span>
              <span>
                pid(2:3 T0):{' '}
                <span className="font-semibold text-[#f59e0b]">
                  {snap.pid.tierIdx >= 3 ? 'off(T>3)' : `T>${snap.pid.tierIdx}`}
                </span>
              </span>
            </>
          )}
          <span className="text-[#2c313a]">│</span>
          <span>
            sticky_ws=<span className="font-semibold text-[#fca5a5]">{snap.stickyWorkingsetCount}</span>
          </span>
          <span className="text-[#2c313a]">│</span>
          <span>
            shadow=<span className="text-[#d4d4cc]">{snap.shadowCount}</span>
          </span>
        </div>

        <span className="text-[9.5px] text-[#38bdf8]/80">
          {showDualLists
            ? 'separate FILE & ANON rings · shared max_seq'
            : 'evict-time FD promo · active := top_2_gens'}
        </span>
      </div>

      <MglruGenGrid
        variant="base"
        snap={snap}
        selectedFolioId={selectedFolioId}
        compact={compact}
        dense={dense}
        onSelectFolio={onSelectFolio}
      />
    </div>
  );
}

function MglruGenGrid({
  variant,
  snap,
  selectedFolioId,
  compact,
  dense,
  onSelectFolio,
}: {
  variant: 'fg' | 'base';
  snap: MglruFgSnapshot | MglruFgRdSnapshot | MglruBaseSnapshot;
  selectedFolioId?: number | null;
  compact: boolean;
  dense: boolean;
  onSelectFolio?: (folio: MglruFolioSnapshot) => void;
}) {
  const showDualLists = snap.anonCount > 0;
  const fileCol = (
    <MglruTypeColumn
      variant={variant}
      lruKind="FILE"
      showDualLists={showDualLists}
      minSeqForType={snap.minSeqFile}
      maxSeq={snap.maxSeq}
      gens={snap.fileGenerations}
      pid={snap.pid}
      count={snap.fileCount}
      selectedFolioId={selectedFolioId}
      compact={compact}
      dense={dense}
      onSelectFolio={onSelectFolio}
    />
  );
  if (!showDualLists) return fileCol;
  return (
    <div className={`grid grid-cols-1 gap-2 ${compact ? '' : 'xl:grid-cols-2'}`}>
      {fileCol}
      <MglruTypeColumn
        variant={variant}
        lruKind="ANON"
        showDualLists
        minSeqForType={snap.minSeqAnon}
        maxSeq={snap.maxSeq}
        gens={snap.anonGenerations}
        pid={snap.anonPid}
        count={snap.anonCount}
        selectedFolioId={selectedFolioId}
        compact={compact}
        dense={dense}
        onSelectFolio={onSelectFolio}
      />
    </div>
  );
}

/* =========================== CLRU =========================== */

function ClruInternals({
  snap,
  compact,
  dense,
}: {
  snap: ClruSnapshot;
  compact: boolean;
  dense: boolean;
}) {
  const hasAnon = snap.activeAnon.length + snap.inactiveAnon.length > 0;

  const renderPair = (
    lruKind: 'FILE' | 'ANON',
    activeList: ClruSnapshot['activeFile'],
    inactiveList: ClruSnapshot['inactiveFile'],
    isLow: boolean
  ) => {
    const isAnon = lruKind === 'ANON';
    return (
      <div className="flex flex-col gap-1.5">
        {hasAnon && (
          <div
            className={`flex items-center justify-between border px-2 py-0.5 font-mono text-[9.5px] tabular-nums ${
              isAnon
                ? 'border-[#c084fc]/35 bg-[#130d19] text-[#d8b4fe]'
                : 'border-[#38bdf8]/35 bg-[#0a131a] text-[#7dd3fc]'
            }`}
          >
            <span className="font-bold">
              {lruKind} PAIR{' '}
              <span className="font-normal text-[#8c929b]">
                (act:{activeList.length} / inact:{inactiveList.length})
              </span>
            </span>
            <span className={isLow ? 'font-semibold text-[#fbbf24]' : 'text-[#666d78]'}>
              inact_low={isLow ? '1' : '0'}
            </span>
          </div>
        )}

        <div className="border border-[#f59e0b]/35 bg-[#15110a] p-2">
          <div className="mb-1 flex items-center justify-between font-mono text-[10px]">
            <span className="font-semibold text-[#f59e0b]">
              LRU_ACTIVE_{lruKind} ({activeList.length}p)
            </span>
            <span className="text-[9px] text-[#666d78]">head -&gt; tail (demote)</span>
          </div>
          {activeList.length === 0 ? (
            <div className="py-0.5 font-mono text-[10px] text-[#454b54]">(empty)</div>
          ) : (
            <div className={`flex flex-wrap ${dense ? 'gap-[3px]' : 'gap-1'}`}>
              {activeList.map((f) => (
                <GenericPageTile
                  key={f.pageId}
                  label={f.label}
                  tag={f.tag}
                  dense={dense}
                  badge={f.referenced ? 'R1' : 'R0'}
                  badgeTone={f.referenced ? 'amber' : 'slate'}
                  accentClass="border-[#f59e0b]/45 bg-[#1e170c] text-[#fde68a]"
                  justHit={f.justHit}
                  justPromoted={f.justPromoted}
                  justInserted={f.justInserted}
                  pteAccessed={f.pteAccessed}
                  title={`${f.label} | ACTIVE_${lruKind} | ${f.channel === 'mapped' ? 'PT/mmap' : 'FD/read'} | PG_referenced=${f.referenced ? 1 : 0}${f.pteAccessed ? ' | PTE A=1' : ''} | hits=${f.accessCount}`}
                />
              ))}
            </div>
          )}
        </div>

        <div
          className={`border p-2 ${
            isAnon
              ? 'border-[#c084fc]/35 bg-[#110c17]'
              : 'border-[#38bdf8]/35 bg-[#0b1218]'
          }`}
        >
          <div className="mb-1 flex items-center justify-between font-mono text-[10px]">
            <span className={`font-semibold ${isAnon ? 'text-[#c084fc]' : 'text-[#38bdf8]'}`}>
              LRU_INACTIVE_{lruKind} ({inactiveList.length}p)
            </span>
            <span className="text-[9px] text-[#f87171]">
              head -&gt; tail ({isAnon ? 'swap out' : 'evict'} R=0)
            </span>
          </div>
          {inactiveList.length === 0 ? (
            <div className="py-0.5 font-mono text-[10px] text-[#454b54]">(empty)</div>
          ) : (
            <div className={`flex flex-wrap ${dense ? 'gap-[3px]' : 'gap-1'}`}>
              {inactiveList.map((f) => (
                <GenericPageTile
                  key={f.pageId}
                  label={f.label}
                  tag={f.tag}
                  dense={dense}
                  badge={f.referenced ? 'R1' : f.workingset ? 'W' : 'R0'}
                  badgeTone={f.referenced ? 'emerald' : f.workingset ? 'violet' : 'slate'}
                  accentClass={
                    isAnon
                      ? 'border-[#c084fc]/35 bg-[#170f21] text-[#e9d5ff]'
                      : 'border-[#38bdf8]/35 bg-[#0d1821] text-[#bae6fd]'
                  }
                  justHit={f.justHit}
                  justPromoted={f.justPromoted}
                  justInserted={f.justInserted}
                  pteAccessed={f.pteAccessed}
                  title={`${f.label} | INACTIVE_${lruKind} | PG_referenced=${f.referenced ? 1 : 0} | PG_workingset=${f.workingset ? 1 : 0}${f.pteAccessed ? ' | PTE A=1 (awaits rmap)' : ''}`}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="k-inset flex flex-wrap items-center justify-between gap-2 px-2 py-1 font-mono text-[10px] tabular-nums">
        <span className="text-[#8c929b]">
          {hasAnon ? (
            <>
              4-list LRU · file=
              <span className="text-[#38bdf8]">
                {snap.activeFile.length + snap.inactiveFile.length}p
              </span>{' '}
              anon=
              <span className="text-[#c084fc]">
                {snap.activeAnon.length + snap.inactiveAnon.length}p
              </span>
            </>
          ) : (
            <>
              act=<span className="text-[#f59e0b]">{snap.activeFile.length}</span> inact=
              <span className="text-[#38bdf8]">{snap.inactiveFile.length}</span>
            </>
          )}
        </span>
        <span
          className={`px-1 text-[9px] font-semibold ${
            snap.inactiveIsLow
              ? 'bg-[#f59e0b]/20 text-[#fbbf24]'
              : 'text-[#666d78]'
          }`}
        >
          inactive_is_low={snap.inactiveIsLow ? '1' : '0'}
        </span>
      </div>

      {hasAnon ? (
        <div className={`grid grid-cols-1 gap-2 ${compact ? '' : 'xl:grid-cols-2'}`}>
          {renderPair('FILE', snap.activeFile, snap.inactiveFile, snap.fileInactiveIsLow)}
          {renderPair('ANON', snap.activeAnon, snap.inactiveAnon, snap.anonInactiveIsLow)}
        </div>
      ) : (
        renderPair('FILE', snap.activeFile, snap.inactiveFile, snap.fileInactiveIsLow)
      )}
    </div>
  );
}

/* =========================== ARC =========================== */

function ArcInternals({ snap, dense }: { snap: ArcSnapshot; dense: boolean }) {
  const pPct = snap.capacity > 0 ? (snap.p / snap.capacity) * 100 : 0;
  const t1Pct = snap.capacity > 0 ? (snap.t1.length / snap.capacity) * 100 : 0;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="k-inset px-2 py-1.5 font-mono text-[10px] tabular-nums">
        <div className="mb-1 flex items-center justify-between">
          <span className="text-[#38bdf8]">T1={snap.t1.length}</span>
          <span className="font-bold text-[#f59e0b]">
            target p={snap.p}/{snap.capacity}
          </span>
          <span className="text-[#c084fc]">T2={snap.t2.length}</span>
        </div>
        <div className="relative h-2 w-full bg-[#171a1f]">
          <div
            className="absolute inset-y-0 left-0 bg-[#38bdf8]/65 transition-all duration-150"
            style={{ width: `${t1Pct}%` }}
          />
          <div
            className="absolute inset-y-0 right-0 bg-[#c084fc]/65 transition-all duration-150"
            style={{ width: `${Math.max(0, 100 - t1Pct)}%` }}
          />
          <div
            className="absolute inset-y-0 w-1 bg-[#f59e0b] transition-all duration-150"
            style={{ left: `calc(${pPct}% - 2px)` }}
          />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        <div className="border border-[#38bdf8]/30 bg-[#0b1218] p-2">
          <div className="mb-1 font-mono text-[9px] font-semibold uppercase text-[#38bdf8]">
            T1 :: Recent ({snap.t1.length})
          </div>
          <div className={`flex flex-wrap ${dense ? 'gap-[3px]' : 'gap-1'}`}>
            {snap.t1.length === 0 ? (
              <span className="font-mono text-[10px] text-[#454b54]">(empty)</span>
            ) : (
              snap.t1.map((n) => (
                <GenericPageTile
                  key={n.pageId}
                  label={n.label}
                  tag={n.tag}
                  dense={dense}
                  accentClass="border-[#38bdf8]/40 bg-[#0e1923] text-[#bae6fd]"
                  justHit={n.justHit}
                  justInserted={n.justInserted}
                  pteAccessed={n.pteAccessed}
                  title={`${n.label} | ARC T1${n.pteAccessed ? ' | PTE A=1 (awaits rmap at REPLACE)' : ''}`}
                />
              ))
            )}
          </div>
        </div>

        <div className="border border-[#c084fc]/35 bg-[#130f19] p-2">
          <div className="mb-1 font-mono text-[9px] font-semibold uppercase text-[#c084fc]">
            T2 :: Frequent ({snap.t2.length})
          </div>
          <div className={`flex flex-wrap ${dense ? 'gap-[3px]' : 'gap-1'}`}>
            {snap.t2.length === 0 ? (
              <span className="font-mono text-[10px] text-[#454b54]">(empty)</span>
            ) : (
              snap.t2.map((n) => (
                <GenericPageTile
                  key={n.pageId}
                  label={n.label}
                  tag={n.tag}
                  dense={dense}
                  accentClass="border-[#c084fc]/45 bg-[#1b1424] text-[#e9d5ff]"
                  justHit={n.justHit}
                  justInserted={n.justInserted}
                  pteAccessed={n.pteAccessed}
                  title={`${n.label} | ARC T2${n.pteAccessed ? ' | PTE A=1 (awaits rmap at REPLACE)' : ''}`}
                />
              ))
            )}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        <div
          className={`border border-dashed p-1.5 ${
            snap.lastGhostHit === 'b1'
              ? 'border-[#f59e0b] bg-[#1a140a]'
              : 'border-[#252a32] bg-[#08090a]'
          }`}
        >
          <div className="mb-1 font-mono text-[9px] text-[#6d7480]">
            B1 ghost ({snap.b1.length}) p++
          </div>
          <div className="flex flex-wrap gap-1">
            {snap.b1.slice(0, 10).map((n) => (
              <span
                key={n.pageId}
                className="border border-dashed border-[#38bdf8]/40 px-1 py-0 font-mono text-[9px] text-[#7dd3fc]/70"
              >
                {n.label}
              </span>
            ))}
            {snap.b1.length > 10 && (
              <span className="font-mono text-[9px] text-[#555b65]">
                +{snap.b1.length - 10}
              </span>
            )}
          </div>
        </div>

        <div
          className={`border border-dashed p-1.5 ${
            snap.lastGhostHit === 'b2'
              ? 'border-[#f59e0b] bg-[#1a140a]'
              : 'border-[#252a32] bg-[#08090a]'
          }`}
        >
          <div className="mb-1 font-mono text-[9px] text-[#6d7480]">
            B2 ghost ({snap.b2.length}) p--
          </div>
          <div className="flex flex-wrap gap-1">
            {snap.b2.slice(0, 10).map((n) => (
              <span
                key={n.pageId}
                className="border border-dashed border-[#c084fc]/40 px-1 py-0 font-mono text-[9px] text-[#d8b4fe]/70"
              >
                {n.label}
              </span>
            ))}
            {snap.b2.length > 10 && (
              <span className="font-mono text-[9px] text-[#555b65]">
                +{snap.b2.length - 10}
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* =========================== SIEVE =========================== */

function SieveInternals({ snap, dense }: { snap: SieveSnapshot; dense: boolean }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="k-inset flex items-center justify-between px-2 py-1 font-mono text-[10px]">
        <span className="text-[#2dd4bf]">HEAD (insert) -&gt;</span>
        <span className="font-semibold text-[#f59e0b]">
          hand_idx={snap.handIndex >= 0 ? snap.handIndex : 'tail'}
        </span>
        <span className="text-[#666d78]">&lt;- sweep tail..head</span>
      </div>

      <div className={`border border-[#2dd4bf]/30 bg-[#0b1314] p-2 ${dense ? 'pb-2' : 'pb-5'}`}>
        {snap.entries.length === 0 ? (
          <div className="py-1 font-mono text-[10px] text-[#454b54]">(empty)</div>
        ) : (
          <div className={`flex flex-wrap ${dense ? 'gap-[3px]' : 'gap-x-1 gap-y-4'}`}>
            {snap.entries.map((n) => (
              <GenericPageTile
                key={n.pageId}
                label={n.label}
                tag={n.tag}
                dense={dense}
                badge={n.visited ? 'V1' : 'V0'}
                badgeTone={n.visited ? 'emerald' : 'slate'}
                accentClass={
                  n.visited
                    ? 'border-[#2dd4bf]/55 bg-[#0e1f1f] text-[#ccfbf1]'
                    : 'border-[#272c34] bg-[#111418] text-[#9ca3af]'
                }
                isPointer={n.isHand}
                pointerLabel="HAND"
                justHit={n.justHit}
                justInserted={n.justInserted}
                pteAccessed={n.pteAccessed}
                title={`${n.label} | visited=${n.visited ? 1 : 0}${n.pteAccessed ? ' | PTE A=1 (awaits rmap at hand)' : ''}${n.isHand ? ' | HAND' : ''}`}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/* =========================== LFU =========================== */

function LfuInternals({ snap, dense }: { snap: LfuSnapshot; dense: boolean }) {
  const shown = snap.buckets.slice(0, 6);
  const hiddenCount = Math.max(0, snap.buckets.length - shown.length);

  return (
    <div className="flex flex-col gap-1">
      <div className="k-inset flex items-center justify-between px-2 py-1 font-mono text-[10px]">
        <span className="text-[#fb7185]">freq buckets (no aging decay)</span>
        <span className="text-[#ef4444]">evict min_freq={snap.minFreq}</span>
      </div>

      {shown.length === 0 ? (
        <div className="py-1 font-mono text-[10px] text-[#454b54]">(empty)</div>
      ) : (
        shown.map((b) => {
          const isMin = b.freq === snap.minFreq;
          return (
            <div
              key={b.freq}
              className={`flex items-start gap-2 border px-2 py-1 ${
                isMin
                  ? 'border-[#ef4444]/40 bg-[#190e0f]'
                  : 'border-[#1f242b] bg-[#0b0d10]'
              }`}
            >
              <span
                className={`mt-0.5 shrink-0 px-1.5 py-0 font-mono text-[9px] font-bold tabular-nums ${
                  isMin
                    ? 'bg-[#ef4444]/20 text-[#fca5a5]'
                    : b.freq >= 8
                      ? 'bg-[#fb7185]/20 text-[#fda4af]'
                      : 'bg-[#1c2026] text-[#9ca3af]'
                }`}
              >
                f={b.freq}
              </span>
              <div className={`flex flex-wrap ${dense ? 'gap-[3px]' : 'gap-1'}`}>
                {b.entries.map((n) => (
                  <GenericPageTile
                    key={n.pageId}
                    label={n.label}
                    tag={n.tag}
                    dense={dense}
                    accentClass={
                      b.freq >= 8
                        ? 'border-[#fb7185]/45 bg-[#201014] text-[#fecdd3]'
                        : 'border-[#272c34] bg-[#121519] text-[#d4d4cc]'
                    }
                    justHit={n.justHit}
                    justInserted={n.justInserted}
                    pteAccessed={n.pteAccessed}
                    title={`${n.label} | freq=${b.freq}${n.pteAccessed ? ' | PTE A=1 (awaits rmap +1 at eviction)' : ''}`}
                  />
                ))}
              </div>
            </div>
          );
        })
      )}
      {hiddenCount > 0 && (
        <div className="font-mono text-[9px] text-[#666d78]">
          ... +{hiddenCount} lower bucket(s) (min f={snap.minFreq})
        </div>
      )}
    </div>
  );
}

/* =========================== PLAIN LRU & MRU =========================== */

function LinearInternals({ snap, dense }: { snap: LinearSnapshot; dense: boolean }) {
  const isMru = snap.kind === 'mru';
  return (
    <div className="flex flex-col gap-1.5">
      <div className="k-inset flex items-center justify-between px-2 py-1 font-mono text-[10px]">
        <span className={isMru ? 'font-semibold text-[#ef4444]' : 'text-[#4ade80]'}>
          {isMru ? 'MRU HEAD [EVICT]' : 'MRU HEAD'}
        </span>
        <span className={isMru ? 'text-[#737a85]' : 'font-semibold text-[#ef4444]'}>
          {isMru ? 'LRU TAIL (kept)' : 'LRU TAIL [EVICT]'}
        </span>
      </div>

      <div className="border border-[#20242b] bg-[#0b0d10] p-2">
        {snap.entries.length === 0 ? (
          <div className="py-1 font-mono text-[10px] text-[#454b54]">(empty)</div>
        ) : (
          <div className={`flex flex-wrap ${dense ? 'gap-[3px]' : 'gap-1'}`}>
            {snap.entries.map((n, idx) => {
              const isVictim =
                (isMru && idx === 0) || (!isMru && idx === snap.entries.length - 1);
              return (
                <GenericPageTile
                  key={n.pageId}
                  label={n.label}
                  tag={n.tag}
                  dense={dense}
                  subText={`x${n.accessCount}`}
                  accentClass={
                    isVictim
                      ? 'border-[#ef4444]/60 bg-[#261012] text-[#fecaca]'
                      : isMru
                        ? 'border-[#fb923c]/35 bg-[#1b120c] text-[#fed7aa]'
                        : 'border-[#2a2f37] bg-[#13161a] text-[#dcdcd6]'
                  }
                  justHit={n.justHit}
                  justInserted={n.justInserted}
                  pteAccessed={n.pteAccessed}
                  title={`${n.label} | hits=${n.accessCount}${n.pteAccessed ? ' | PTE A=1 (awaits rmap at tail)' : ''}`}
                />
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
