import { SIM_PMD_SIZE } from '../engine/mm';
import type { MglruFolioSnapshot, WorkloadTag } from '../engine/types';

/**
 * Cohesive hardware / thermal-phosphor tier ramp (no neon SaaS purple/magenta):
 *   T0 (cold, 0..1)  -> oscilloscope steel-cyan
 *   T1 (ws, 2)       -> Tektronix amber
 *   T2 (active, 3..4)-> signal orange
 *   T3 (hot, 5..7)   -> incandescent crimson-vermilion
 */
export const TIER_STYLES = [
  {
    name: 'T0',
    border: 'border-[#38bdf8]/40',
    bg: 'bg-[#0d1821]',
    text: 'text-[#bae6fd]',
    pip: 'bg-[#38bdf8]',
    hex: '#38bdf8',
  },
  {
    name: 'T1',
    border: 'border-[#f59e0b]/50',
    bg: 'bg-[#1f170b]',
    text: 'text-[#fde68a]',
    pip: 'bg-[#f59e0b]',
    hex: '#f59e0b',
  },
  {
    name: 'T2',
    border: 'border-[#f97316]/60',
    bg: 'bg-[#26140a]',
    text: 'text-[#fed7aa]',
    pip: 'bg-[#f97316]',
    hex: '#f97316',
  },
  {
    name: 'T3',
    border: 'border-[#ef4444]/65',
    bg: 'bg-[#290f11]',
    text: 'text-[#fecaca]',
    pip: 'bg-[#ef4444]',
    hex: '#ef4444',
  },
];

function tagDotColor(tag: WorkloadTag): string {
  switch (tag) {
    case 'hot':
      return 'bg-[#ef4444]';
    case 'exec':
      return 'bg-[#c084fc]';
    case 'phase_b':
      return 'bg-[#4ade80]';
    case 'phase_a':
      return 'bg-[#f59e0b]';
    case 'warm':
      return 'bg-[#38bdf8]';
    case 'scan':
    case 'cold':
      return 'bg-[#525862]';
  }
}

interface MglruTileProps {
  folio: MglruFolioSnapshot;
  selected?: boolean;
  compact?: boolean;
  dense?: boolean;
  onSelect?: (folio: MglruFolioSnapshot) => void;
}

/**
 * Dedicated tile for MGLRU-FG (3-bit refs 0..7, lockless ^gN lazy promotion, active := refs>=3).
 */
export function MglruFgFolioTile({
  folio,
  selected = false,
  compact = false,
  dense = false,
  onSelect,
}: MglruTileProps) {
  const tierStyle = TIER_STYLES[Math.min(3, Math.max(0, folio.tier))];
  const animClass = folio.justPromoted
    ? 'animate-promote-pulse'
    : folio.justHit
      ? 'animate-hit-pulse'
      : '';
  const ringClass = selected
    ? 'outline outline-2 outline-[#4ade80]'
    : folio.justInserted
      ? 'outline outline-1 outline-[#38bdf8]/80'
      : '';
  const logicalRefs = folio.flagAge * 5 + folio.refs;
  const ptLoc =
    folio.channel === 'mapped'
      ? ` | PT pmd=${Math.floor(folio.pageId / SIM_PMD_SIZE)}[${((folio.pageId % SIM_PMD_SIZE) + SIM_PMD_SIZE) % SIM_PMD_SIZE}]`
      : ' | XArray FD';
  const tooltip = `${folio.label} (${folio.lruType.toUpperCase()}, id=${folio.pageId}${ptLoc}) | MGLRU-FG gen=${folio.flagGen}${folio.lazyPromoted ? ` [lockless lazy from list g${folio.listGen}]` : ''} | phys_refs=${folio.refs}/7 | logical_refs=${logicalRefs} | Tier ${folio.tier} | ${folio.activeMetric ? 'ACTIVE (refs>=3)' : 'INACTIVE'}${folio.pteAccessed ? ' | PTE A=1' : ''}`;

  if (dense) {
    return (
      <button
        type="button"
        onClick={() => onSelect?.(folio)}
        title={tooltip}
        className={`group relative flex w-[41px] flex-col justify-between border px-[3px] py-[2px] font-mono transition-colors hover:brightness-125 ${tierStyle.border} ${tierStyle.bg} ${
          folio.lazyPromoted ? 'border-dashed border-[#4ade80]/85' : ''
        } ${animClass} ${ringClass}`}
      >
        <div className="flex w-full items-center justify-between gap-0.5">
          <span className={`truncate text-[8.5px] font-semibold leading-none ${tierStyle.text}`}>
            {folio.label}
          </span>
          {folio.pteAccessed && (
            <span className="h-1 w-1 shrink-0 bg-[#4ade80]" title="PTE A=1" />
          )}
        </div>
        <div className="mt-[2px] h-[2px] w-full bg-[#191d23]">
          <div
            className={`h-full ${tierStyle.pip}`}
            style={{ width: `${Math.round((folio.refs / 7) * 100)}%` }}
          />
        </div>
        <span className={`absolute top-0 left-0 h-[3px] w-[3px] ${tagDotColor(folio.tag)}`} />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onSelect?.(folio)}
      title={tooltip}
      className={`group relative flex flex-col justify-between border font-mono transition-colors hover:brightness-125 ${
        compact ? 'min-w-[42px] px-1 py-0.5' : 'min-w-[54px] px-1.5 py-1'
      } ${tierStyle.border} ${tierStyle.bg} ${
        folio.lazyPromoted ? 'border-dashed border-[#4ade80]/80' : ''
      } ${animClass} ${ringClass}`}
    >
      <div className="flex w-full items-center justify-between gap-0.5">
        <span
          className={`font-semibold leading-none tracking-tight ${
            compact ? 'text-[10px]' : 'text-[11px]'
          } ${tierStyle.text}`}
        >
          {folio.label}
        </span>

        <div className="flex items-center gap-0.5">
          {folio.pteAccessed && (
            <span className="h-1.5 w-1.5 bg-[#4ade80]" title="PTE Accessed bit = 1" />
          )}
          {folio.lazyPromoted && (
            <span
              className="bg-[#4ade80]/20 px-0.5 text-[8px] font-bold leading-tight text-[#4ade80]"
              title="Lockless lazy gen promotion (0 lru_lock)"
            >
              ^g{folio.flagGen}
            </span>
          )}
        </div>
      </div>

      {/* 7-segment 3-bit refs meter */}
      <div className="mt-1 flex w-full items-center justify-between gap-1">
        <div className="flex flex-1 gap-[1.5px]">
          {Array.from({ length: 7 }).map((_, idx) => (
            <span
              key={idx}
              className={`h-[3px] flex-1 ${idx < folio.refs ? tierStyle.pip : 'bg-[#1b1f25]'}`}
            />
          ))}
        </div>
        {!compact && (
          <span className="text-[9px] leading-none text-[#7a818c] tabular-nums">
            {folio.refs}
          </span>
        )}
      </div>

      <span className={`absolute top-0 left-0 h-1 w-1 ${tagDotColor(folio.tag)}`} />
    </button>
  );
}

/**
 * Dedicated tile for Mainline MGLRU (2-bit refs 0..4 + separate sticky PG_workingset bit).
 */
export function MglruBaseFolioTile({
  folio,
  selected = false,
  compact = false,
  dense = false,
  onSelect,
}: MglruTileProps) {
  const tierStyle = TIER_STYLES[Math.min(3, Math.max(0, folio.tier))];
  const animClass = folio.justPromoted
    ? 'animate-promote-pulse'
    : folio.justHit
      ? 'animate-hit-pulse'
      : '';
  const ringClass = selected
    ? 'outline outline-2 outline-[#38bdf8]'
    : folio.justInserted
      ? 'outline outline-1 outline-[#38bdf8]/80'
      : '';
  const ptLoc =
    folio.channel === 'mapped'
      ? ` | PT pmd=${Math.floor(folio.pageId / SIM_PMD_SIZE)}[${((folio.pageId % SIM_PMD_SIZE) + SIM_PMD_SIZE) % SIM_PMD_SIZE}]`
      : ' | XArray FD';
  const tooltip = `${folio.label} (${folio.lruType.toUpperCase()}, id=${folio.pageId}${ptLoc}) | Mainline gen=${folio.flagGen} | refs=${folio.refs}/4 | Tier ${folio.tier}${folio.workingset ? ' | Sticky PG_workingset=1' : ''} | ${folio.activeMetric ? 'IN ACT_WIN (top 2 gens)' : 'INACTIVE'}${folio.pteAccessed ? ' | PTE A=1' : ''}`;

  if (dense) {
    return (
      <button
        type="button"
        onClick={() => onSelect?.(folio)}
        title={tooltip}
        className={`group relative flex w-[41px] flex-col justify-between border px-[3px] py-[2px] font-mono transition-colors hover:brightness-125 ${tierStyle.border} ${tierStyle.bg} ${
          folio.workingset ? 'border-r-2 border-r-[#ef4444]/85' : ''
        } ${animClass} ${ringClass}`}
      >
        <div className="flex w-full items-center justify-between gap-0.5">
          <span className={`truncate text-[8.5px] font-semibold leading-none ${tierStyle.text}`}>
            {folio.label}
          </span>
          {folio.pteAccessed && (
            <span className="h-1 w-1 shrink-0 bg-[#38bdf8]" title="PTE A=1" />
          )}
        </div>
        <div className="mt-[2px] h-[2px] w-full bg-[#191d23]">
          <div
            className={`h-full ${tierStyle.pip}`}
            style={{ width: `${Math.round((folio.refs / 4) * 100)}%` }}
          />
        </div>
        <span className={`absolute top-0 left-0 h-[3px] w-[3px] ${tagDotColor(folio.tag)}`} />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onSelect?.(folio)}
      title={tooltip}
      className={`group relative flex flex-col justify-between border font-mono transition-colors hover:brightness-125 ${
        compact ? 'min-w-[42px] px-1 py-0.5' : 'min-w-[54px] px-1.5 py-1'
      } ${tierStyle.border} ${tierStyle.bg} ${animClass} ${ringClass}`}
    >
      <div className="flex w-full items-center justify-between gap-0.5">
        <span
          className={`font-semibold leading-none tracking-tight ${
            compact ? 'text-[10px]' : 'text-[11px]'
          } ${tierStyle.text}`}
        >
          {folio.label}
        </span>

        <div className="flex items-center gap-0.5">
          {folio.pteAccessed && (
            <span className="h-1.5 w-1.5 bg-[#38bdf8]" title="PTE Accessed bit = 1" />
          )}
          {folio.workingset && (
            <span
              className="bg-[#ef4444]/25 px-0.5 text-[8px] font-bold leading-tight text-[#fca5a5]"
              title="Sticky PG_workingset (Tier 3 lock)"
            >
              W
            </span>
          )}
        </div>
      </div>

      {/* 4-segment baseline refs meter */}
      <div className="mt-1 flex w-full items-center justify-between gap-1">
        <div className="flex flex-1 gap-[2px]">
          {Array.from({ length: 4 }).map((_, idx) => (
            <span
              key={idx}
              className={`h-[3px] flex-1 ${idx < folio.refs ? tierStyle.pip : 'bg-[#1b1f25]'}`}
            />
          ))}
        </div>
        {!compact && (
          <span className="text-[9px] leading-none text-[#7a818c] tabular-nums">
            {folio.refs}
          </span>
        )}
      </div>

      <span className={`absolute top-0 left-0 h-1 w-1 ${tagDotColor(folio.tag)}`} />
    </button>
  );
}

interface GenericTileProps {
  label: string;
  tag: WorkloadTag;
  subText?: string;
  badge?: string;
  badgeTone?: 'emerald' | 'amber' | 'violet' | 'cyan' | 'rose' | 'slate';
  accentClass?: string;
  justHit?: boolean;
  justPromoted?: boolean;
  justInserted?: boolean;
  pteAccessed?: boolean;
  ghost?: boolean;
  isPointer?: boolean;
  pointerLabel?: string;
  dense?: boolean;
  title?: string;
}

const BADGE_COLORS: Record<NonNullable<GenericTileProps['badgeTone']>, string> = {
  emerald: 'bg-[#4ade80]/20 text-[#4ade80]',
  amber: 'bg-[#f59e0b]/20 text-[#fbbf24]',
  violet: 'bg-[#c084fc]/20 text-[#d8b4fe]',
  cyan: 'bg-[#38bdf8]/20 text-[#7dd3fc]',
  rose: 'bg-[#ef4444]/20 text-[#fca5a5]',
  slate: 'bg-[#23272e] text-[#9ca3af]',
};

export function GenericPageTile({
  label,
  tag,
  subText,
  badge,
  badgeTone = 'slate',
  accentClass = 'border-[#2a2f37] bg-[#13161a] text-[#dcdcd6]',
  justHit,
  justPromoted,
  justInserted,
  pteAccessed = false,
  ghost = false,
  isPointer = false,
  pointerLabel,
  dense = false,
  title,
}: GenericTileProps) {
  const anim = justPromoted
    ? 'animate-promote-pulse'
    : justHit
      ? 'animate-hit-pulse'
      : '';

  if (dense) {
    return (
      <div
        title={title ?? label}
        className={`relative flex w-[41px] items-center justify-between gap-0.5 border px-[3px] py-[3px] font-mono transition-colors ${accentClass} ${
          ghost ? 'border-dashed opacity-50' : ''
        } ${justInserted ? 'outline outline-1 outline-[#38bdf8]/80' : ''} ${
          isPointer ? 'outline outline-2 outline-[#f59e0b]' : ''
        } ${anim}`}
      >
        <span className="truncate text-[8.5px] font-semibold leading-none">{label}</span>
        {pteAccessed && (
          <span
            className="h-1 w-1 shrink-0 bg-[#4ade80]"
            title="Hardware PTE Accessed bit = 1 (awaits rmap at eviction)"
          />
        )}
        <span className={`absolute top-0 left-0 h-[3px] w-[3px] ${tagDotColor(tag)}`} />
      </div>
    );
  }

  return (
    <div
      title={title ?? label}
      className={`relative flex min-w-[46px] flex-col items-center justify-center border px-1.5 py-1 font-mono transition-colors ${accentClass} ${
        ghost ? 'border-dashed opacity-50' : ''
      } ${justInserted ? 'outline outline-1 outline-[#38bdf8]/80' : ''} ${
        isPointer ? 'outline outline-2 outline-[#f59e0b]' : ''
      } ${anim}`}
    >
      <div className="flex w-full items-center justify-between gap-1">
        <span className="text-[11px] font-semibold leading-none">{label}</span>
        <div className="flex items-center gap-0.5">
          {pteAccessed && (
            <span
              className="h-1.5 w-1.5 bg-[#4ade80]"
              title="Hardware PTE Accessed bit = 1 (awaits rmap at eviction)"
            />
          )}
          {badge && (
            <span
              className={`px-0.5 text-[8px] font-bold leading-tight ${BADGE_COLORS[badgeTone]}`}
            >
              {badge}
            </span>
          )}
        </div>
      </div>
      {subText && (
        <span className="mt-0.5 text-[9px] leading-none text-[#7a818c] tabular-nums">
          {subText}
        </span>
      )}

      {isPointer && pointerLabel && (
        <span className="absolute -bottom-3.5 left-1/2 -translate-x-1/2 whitespace-nowrap bg-[#f59e0b] px-1 py-0 text-[8px] font-bold text-[#08090a]">
          ^{pointerLabel}
        </span>
      )}

      <span className={`absolute top-0 left-0 h-1 w-1 ${tagDotColor(tag)}`} />
    </div>
  );
}
