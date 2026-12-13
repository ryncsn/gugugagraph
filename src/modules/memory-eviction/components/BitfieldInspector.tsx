import { SIM_PMD_SIZE } from '../engine/mm';
import type { MglruFolioSnapshot, MglruSnapshot } from '../engine/types';

interface BitfieldInspectorProps {
  folio: MglruFolioSnapshot | null;
  activeSnap: MglruSnapshot;
  mode: 'fg_rd' | 'fg' | 'base';
}

export function BitfieldInspector({ folio, activeSnap, mode }: BitfieldInspectorProps) {
  const isFg = mode !== 'base';
  const isRd = mode === 'fg_rd';
  const activeFolio =
    folio ??
    activeSnap.generations
      .flatMap((g) => g.folios)
      .sort((a, b) => b.flagAge * 8 + b.refs - (a.flagAge * 8 + a.refs))[0] ??
    null;

  const refs = activeFolio?.refs ?? 0;
  const gen = activeFolio?.flagGen ?? 0;
  const genEncoded = activeFolio ? gen + 1 : 0;

  // MGLRU-FG 3-bit unified encoding (29d1ecb09844:include/linux/mm_inline.h):
  //   bit2 = LRU_REFS_MASK (1 bit), bit1 = PG_workingset, bit0 = PG_referenced
  const fgBit0 = refs & 1;
  const fgBit1 = (refs >> 1) & 1;
  const fgBit2 = (refs >> 2) & 1;

  // Mainline MGLRU 4-bit encoding (f6d850656980^:include/linux/mm_inline.h):
  //   PG_referenced = (refs >= 1), LRU_REFS_MASK (2 bits) = max(refs - 1, 0), PG_workingset = sticky bit
  const basePgRef = refs >= 1 ? 1 : 0;
  const baseMaskVal = refs >= 1 ? Math.min(3, refs - 1) : 0;
  const baseMask1 = (baseMaskVal >> 1) & 1;
  const baseMask0 = baseMaskVal & 1;
  const basePgWs = activeFolio?.workingset ? 1 : 0;

  const packedHex = isFg
    ? `0x${((genEncoded << 3) | refs).toString(16).padStart(2, '0')}`
    : `0x${((genEncoded << 4) | (baseMaskVal << 2) | (basePgWs << 1) | basePgRef)
        .toString(16)
        .padStart(2, '0')}`;

  const predictNextFd = () => {
    if (!activeFolio) return 'step simulation to populate folios';
    if (!isFg) {
      if (activeFolio.refs === 0) {
        return `lru_gen_inc_refs(): folio_set_lru_refs(1) (stays in gen g${activeFolio.flagGen})`;
      }
      if (activeFolio.refs < 4) {
        return `lru_gen_inc_refs(): atomic refs ${activeFolio.refs} -> ${activeFolio.refs + 1} (stays in gen g${activeFolio.flagGen}, no proactive promote)`;
      }
      return activeFolio.workingset
        ? `saturated (refs=4, sticky PG_workingset=1): no-op; awaits sort_folio() at eviction`
        : `refs==4: set sticky PG_workingset=1 (locks to Tier 3 until reclaim)`;
    }

    // Exact 29d1ecb09844:mm/vmscan.c folio_inc_lru_refs(folio, 0)
    const oldRefs = activeFolio.refs;
    const nextRefs = oldRefs + 1;
    const maxGen = ((activeSnap.maxSeq % 4) + 4) % 4;
    const typeMinSeq =
      activeFolio.lruType === 'anon' ? activeSnap.minSeqAnon : activeSnap.minSeqFile;
    const minGen0 = ((typeMinSeq % 4) + 4) % 4;
    const minGen1 = (((typeMinSeq + 1) % 4) + 4) % 4;
    const isMaxGen = activeFolio.flagGen === maxGen;
    const isOld = activeFolio.flagGen === minGen0 || activeFolio.flagGen === minGen1;
    if (oldRefs === 0) {
      return `old_refs==0: lockless cmpxchg refs 0 -> 1 (stays in gen g${activeFolio.flagGen})`;
    }
    if (isMaxGen) {
      return oldRefs >= 7
        ? `gen == max_gen && refs==7: skip cmpxchg (d2795e65b728 no-op)`
        : `gen == max_gen: lockless cmpxchg refs ${oldRefs} -> ${Math.min(7, nextRefs)}`;
    }
    if (nextRefs > 7) {
      return `OVERFLOW: refs 7->8 -> lockless lazy flagGen g${activeFolio.flagGen}->g${(activeFolio.flagGen + 1) % 4}, refs=3 (PROTECTED, 0 lru_lock)`;
    }
    if (nextRefs >= 2 && isOld) {
      return `EXPIRING_PROMOTE: refs>=2 on old gen -> lockless lazy flagGen g${activeFolio.flagGen}->g${(activeFolio.flagGen + 1) % 4}, refs=${Math.min(nextRefs, 3)} (0 lru_lock)`;
    }
    return `lockless cmpxchg: refs ${oldRefs} -> ${nextRefs} (tier=${nextRefs < 2 ? 0 : Math.floor(Math.log2(nextRefs - 1)) + 1})`;
  };

  return (
    <div className="k-panel font-mono text-xs">
      <div className="k-panel-bar flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 text-[11px]">
        <div className="flex items-center gap-2">
          <span className="font-bold text-[#4ade80]">[REG]</span>
          <span className="font-bold text-[#e2e2dc]">struct folio-&gt;flags</span>
          <span
            className={`border px-1.5 py-0 text-[10px] ${
              isFg
                ? 'border-[#4ade80]/45 bg-[#4ade80]/12 text-[#4ade80]'
                : 'border-[#38bdf8]/45 bg-[#38bdf8]/12 text-[#7dd3fc]'
            }`}
          >
            {isRd
              ? 'MGLRU-FGRD: -1 PAGE FLAG + EVICT_TS SHADOW'
              : isFg
                ? 'MGLRU-FG: -1 PAGE FLAG (LRU_REFS_WIDTH=1)'
                : 'MAINLINE: 7 BITS (LRU_REFS_WIDTH=2 + STICKY WS)'}
          </span>
        </div>

        {activeFolio ? (
          <div className="flex flex-wrap items-center gap-2 text-[11px] tabular-nums">
            <span className="font-bold text-[#e2e2dc]">{activeFolio.label}</span>
            <span className="text-[#666d78]">
              pfn={activeFolio.pageId} packed={packedHex}
            </span>
            <span className="text-[#7dd3fc]">
              {activeFolio.channel === 'mapped'
                ? `pmd=${Math.floor(activeFolio.pageId / SIM_PMD_SIZE)}[${((activeFolio.pageId % SIM_PMD_SIZE) + SIM_PMD_SIZE) % SIM_PMD_SIZE}]`
                : 'XArray(FD)'}
            </span>
            {isFg && (
              <span
                className="border border-[#4ade80]/40 bg-[#0d1810] px-1.5 py-0 text-[10px] text-[#4ade80]"
                title="Logical Refs = flagAge * 5 + physical refs (Aging globally decays -5 in O(1))"
              >
                LOGICAL {activeFolio.flagAge * 5 + activeFolio.refs}
              </span>
            )}
            <span className="border border-[#f59e0b]/45 bg-[#1b150a] px-1.5 py-0 text-[10px] text-[#f59e0b]">
              TIER {activeFolio.tier}
            </span>
          </div>
        ) : (
          <span className="text-[10px] text-[#666d78]">no folio selected</span>
        )}
      </div>

      <div className="grid grid-cols-1 gap-3 p-3 lg:grid-cols-2">
        {/* Hardware Bit-Ruler matching active inspection mode */}
        <div
          className={`border p-2.5 ${
            isFg ? 'border-[#27322a] bg-[#0b100d]' : 'border-[#21303c] bg-[#0a1015]'
          }`}
        >
          <div className="mb-2 flex items-center justify-between text-[10px]">
            <span className={`font-semibold ${isFg ? 'text-[#4ade80]' : 'text-[#38bdf8]'}`}>
              {isFg
                ? '+ MGLRU-FG v9 (6 bits :: unified 3-bit refs 0..7)'
                : '- Mainline MGLRU (7 bits :: 2b mask + sticky PG_ws + PG_ref)'}
            </span>
            <span className="text-[#6d7480]">include/linux/mm_inline.h</span>
          </div>

          <div className="grid grid-cols-7 gap-1 text-center tabular-nums">
            {[2, 1, 0].map((b) => {
              const bit = (genEncoded >> b) & 1;
              return (
                <div
                  key={`gen-${b}`}
                  className={`border py-1.5 ${
                    bit
                      ? 'border-[#38bdf8]/65 bg-[#0e1c26] text-[#7dd3fc]'
                      : 'border-[#1f242b] bg-[#08090a] text-[#4b515b]'
                  }`}
                >
                  <div className="text-xs font-bold">{bit}</div>
                  <div className="mt-0.5 text-[8px] text-[#666d78]">GEN[{b}]</div>
                </div>
              );
            })}

            {isFg ? (
              <>
                <div className="border border-dashed border-[#4ade80]/60 bg-[#0d1c12] py-1.5">
                  <div className="text-xs font-bold text-[#4ade80]">FREE</div>
                  <div className="mt-0.5 text-[8px] text-[#4ade80]/80">SAVED</div>
                </div>
                <div
                  className={`border py-1.5 ${
                    fgBit2
                      ? 'border-[#ef4444]/70 bg-[#261012] text-[#fca5a5]'
                      : 'border-[#1f242b] bg-[#08090a] text-[#4b515b]'
                  }`}
                >
                  <div className="text-xs font-bold">{fgBit2}</div>
                  <div className="mt-0.5 text-[8px] text-[#666d78]">MASK[0]</div>
                </div>
                <div
                  className={`border py-1.5 ${
                    fgBit1
                      ? 'border-[#f59e0b]/70 bg-[#21180b] text-[#fde68a]'
                      : 'border-[#1f242b] bg-[#08090a] text-[#4b515b]'
                  }`}
                >
                  <div className="text-xs font-bold">{fgBit1}</div>
                  <div className="mt-0.5 text-[8px] text-[#666d78]">PG_ws</div>
                </div>
                <div
                  className={`border py-1.5 ${
                    fgBit0
                      ? 'border-[#38bdf8]/70 bg-[#0e1c26] text-[#bae6fd]'
                      : 'border-[#1f242b] bg-[#08090a] text-[#4b515b]'
                  }`}
                >
                  <div className="text-xs font-bold">{fgBit0}</div>
                  <div className="mt-0.5 text-[8px] text-[#666d78]">PG_ref</div>
                </div>
              </>
            ) : (
              <>
                <div
                  className={`border py-1.5 ${
                    baseMask1
                      ? 'border-[#f97316]/70 bg-[#26140a] text-[#fed7aa]'
                      : 'border-[#1f242b] bg-[#08090a] text-[#4b515b]'
                  }`}
                >
                  <div className="text-xs font-bold">{baseMask1}</div>
                  <div className="mt-0.5 text-[8px] text-[#666d78]">MASK[1]</div>
                </div>
                <div
                  className={`border py-1.5 ${
                    baseMask0
                      ? 'border-[#f59e0b]/70 bg-[#21180b] text-[#fde68a]'
                      : 'border-[#1f242b] bg-[#08090a] text-[#4b515b]'
                  }`}
                >
                  <div className="text-xs font-bold">{baseMask0}</div>
                  <div className="mt-0.5 text-[8px] text-[#666d78]">MASK[0]</div>
                </div>
                <div
                  className={`border py-1.5 ${
                    basePgWs
                      ? 'border-[#ef4444]/75 bg-[#290f11] text-[#fca5a5]'
                      : 'border-[#1f242b] bg-[#08090a] text-[#4b515b]'
                  }`}
                >
                  <div className="text-xs font-bold">{basePgWs}</div>
                  <div className="mt-0.5 text-[8px] text-[#fca5a5]/80">WS(stk)</div>
                </div>
                <div
                  className={`border py-1.5 ${
                    basePgRef
                      ? 'border-[#38bdf8]/70 bg-[#0e1c26] text-[#bae6fd]'
                      : 'border-[#1f242b] bg-[#08090a] text-[#4b515b]'
                  }`}
                >
                  <div className="text-xs font-bold">{basePgRef}</div>
                  <div className="mt-0.5 text-[8px] text-[#666d78]">PG_ref</div>
                </div>
              </>
            )}
          </div>

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[#1c261f] pt-1.5 text-[10px] text-[#8c929b] tabular-nums">
            {isFg ? (
              <>
                <span>
                  refs=<span className="text-[#e2e2dc]">0b{fgBit2}{fgBit1}{fgBit0}</span> ({refs}/7)
                </span>
                <span>
                  tier=fls({Math.max(0, refs - 1)})=<span className="text-[#f59e0b]">{activeFolio?.tier ?? 0}</span>
                </span>
                <span>
                  ws=<span className="text-[#f59e0b]">{refs >= 2 ? '1' : '0'}</span> act=
                  <span className="text-[#f97316]">{refs >= 3 ? '1' : '0'}</span>
                </span>
              </>
            ) : (
              <>
                <span>
                  refs=<span className="text-[#e2e2dc]">{refs}/4</span> (mask=0b{baseMask1}{baseMask0})
                </span>
                <span>
                  tier=<span className="text-[#f59e0b]">{activeFolio?.tier ?? 0}</span>{' '}
                  {basePgWs ? '(sticky WS->T3)' : '(order_base_2)'}
                </span>
                <span>
                  act_win=<span className="text-[#38bdf8]">{activeFolio?.activeMetric ? '1' : '0'}</span>
                </span>
              </>
            )}
          </div>
        </div>

        {/* git diff -u style Before/After & Transition Oracle */}
        <div className="flex flex-col justify-between gap-2 border border-[#22262d] bg-[#08090a] p-2.5 text-[10px]">
          <div className="space-y-0.5 leading-relaxed">
            <div className="text-[#ef4444]">
              - mainline: LRU_REFS_WIDTH=2 + PG_workingset (sticky T3) + PG_referenced [7b]
            </div>
            <div className="text-[#4ade80]">
              + mglru-fg: LRU_REFS_WIDTH=1 + PG_workingset(b1) + PG_referenced(b0) = 0..7 [6b]
            </div>
            {isRd && (
              <div className="text-[#bef264]">
                + mglru-fgrd (61e84896): shadow packs lruvec-&gt;evictions ts + 3b refs; d &lt; tail activates FD/mmap
              </div>
            )}
          </div>

          <div
            className={`border-l-2 px-2.5 py-1.5 ${
              isFg ? 'border-[#4ade80] bg-[#0d140f]' : 'border-[#38bdf8] bg-[#0b131a]'
            }`}
          >
            <div
              className={`text-[9.5px] font-semibold uppercase ${
                isFg ? 'text-[#4ade80]' : 'text-[#38bdf8]'
              }`}
            >
              NEXT FD HIT ({isFg ? 'MGLRU-FG :: folio_inc_lru_refs' : 'MAINLINE :: lru_gen_inc_refs'}):
            </div>
            <div className="mt-0.5 text-[#dcdcd6]">{predictNextFd()}</div>
          </div>

          {activeFolio?.lazyPromoted && (
            <div className="border-l-2 border-[#f59e0b] bg-[#17120a] px-2.5 py-1 text-[#fde68a]">
              LAZY PROMOTION IN FLIGHT: flags.gen={activeFolio.flagGen} != list.gen=
              {activeFolio.listGen} (lockless CAS; list_move deferred to sort_folio())
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
