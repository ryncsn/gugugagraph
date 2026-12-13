import type { PlatformModule } from './types';

export const PLATFORM_MODULES: PlatformModule[] = [
  {
    id: 'memory-eviction',
    code: '01',
    title: 'vmscan',
    route: 'vmscan',
    subtitle: 'Linux mm/vmscan Page Reclaim & Memory Eviction Lab',
    status: 'active',
  },
  {
    id: 'future',
    code: '02',
    title: 'ext/*',
    route: '',
    subtitle: 'Extensible Systems Visualizer',
    status: 'planned',
  },
];

interface PlatformHeaderProps {
  activeModuleId: string;
  step: number;
  capacity: number;
  phaseLabel: string;
  isPlaying: boolean;
}

export function PlatformHeader({
  activeModuleId,
  step,
  capacity,
  phaseLabel,
  isPlaying,
}: PlatformHeaderProps) {
  return (
    <header className="sticky top-0 z-40 border-b border-[#262b32] bg-[#0c0e10]/95 backdrop-blur-sm">
      <div className="mx-auto flex max-w-[1640px] flex-wrap items-center justify-between gap-2 px-4 py-2 font-mono text-xs">
        {/* Left: Kernel path & module switcher */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="inline-block bg-[#4ade80] px-1.5 py-0.5 text-[11px] font-bold tracking-tight text-[#08090a]">
              MM
            </span>
            <span className="font-semibold text-[#4ade80]">linux/mm/vmscan.c</span>
            <span className="hidden text-[10px] text-[#666d78] sm:inline">
              [Linux 7.4 base → FG v9 29d1ecb0 + FGRD 61e84896]
            </span>
          </div>

          <span className="hidden text-[#2a2f37] md:inline">│</span>

          <div className="hidden items-center gap-1 md:flex">
            {PLATFORM_MODULES.map((m) => {
              const active = m.id === activeModuleId;
              return (
                <span
                  key={m.id}
                  title={m.subtitle}
                  className={`px-2 py-0.5 text-[11px] ${
                    active
                      ? 'border border-[#363d47] bg-[#161a1f] font-semibold text-[#e2e2dc]'
                      : 'text-[#525862]'
                  }`}
                >
                  [{m.code}] {m.title}
                </span>
              );
            })}
          </div>
        </div>

        {/* Right: Kernel / tmux style telemetry readout */}
        <div className="flex flex-wrap items-center gap-0 divide-x divide-[#242930] border border-[#242930] bg-[#08090a] text-[11px] tabular-nums">
          <div className="hidden items-center gap-1.5 px-2.5 py-0.5 sm:flex">
            <span className="text-[#646b75]">PHASE</span>
            <span className="max-w-[290px] truncate text-[#d4d4cc]">{phaseLabel}</span>
          </div>
          <div className="flex items-center gap-1.5 px-2.5 py-0.5">
            <span className="text-[#646b75]">C</span>
            <span className="font-semibold text-[#f59e0b]">{capacity}p</span>
          </div>
          <div className="flex items-center gap-1.5 px-2.5 py-0.5">
            <span className="text-[#646b75]">OP</span>
            <span className="font-semibold text-[#e2e2dc]">
              {step.toString().padStart(5, '0')}
            </span>
          </div>
          <div className="flex items-center gap-1.5 px-2.5 py-0.5">
            <span
              className={`inline-block h-1.5 w-1.5 ${
                isPlaying ? 'animate-pulse bg-[#4ade80]' : 'bg-[#525862]'
              }`}
            />
            <span className={isPlaying ? 'font-semibold text-[#4ade80]' : 'text-[#737a85]'}>
              {isPlaying ? 'RUN' : 'HALT'}
            </span>
          </div>
        </div>
      </div>
    </header>
  );
}
