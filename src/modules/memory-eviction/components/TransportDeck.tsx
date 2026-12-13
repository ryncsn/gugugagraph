import { useState } from 'react';
import type { SimulatorConfig } from '../engine/simulator';
import type { AccessChannel, PageAccessRequest } from '../engine/types';
import { parseCustomSequence, WORKLOAD_LIST, type WorkloadId } from '../engine/workloads';

const SPEED_OPTIONS = [
  { label: '1/s', opsPerSec: 1 },
  { label: '4/s', opsPerSec: 4 },
  { label: '15/s', opsPerSec: 15 },
  { label: '60/s', opsPerSec: 60 },
  { label: 'MAX', opsPerSec: 600 },
];

const CAPACITY_OPTIONS = [64, 128, 256];

interface TransportDeckProps {
  config: SimulatorConfig;
  isPlaying: boolean;
  speedOps: number;
  lastRequest: PageAccessRequest | null;
  onTogglePlay: () => void;
  onStep: (n: number) => void;
  onReset: () => void;
  onTriggerAging: () => void;
  onChangeSpeed: (ops: number) => void;
  onUpdateConfig: (partial: Partial<SimulatorConfig>) => void;
  onInjectCustom: (reqs: Array<Omit<PageAccessRequest, 'step'>>, stepNow?: boolean) => void;
}

export function TransportDeck({
  config,
  isPlaying,
  speedOps,
  lastRequest,
  onTogglePlay,
  onStep,
  onReset,
  onTriggerAging,
  onChangeSpeed,
  onUpdateConfig,
  onInjectCustom,
}: TransportDeckProps) {
  const [showInjector, setShowInjector] = useState(false);
  const [customText, setCustomText] = useState('H01 H01 H01 H02 H02 C01 C02 C03 H01');
  const [injectChannel, setInjectChannel] = useState<AccessChannel>('fd');

  const activeWorkload =
    WORKLOAD_LIST.find((w) => w.id === config.workloadId) ?? WORKLOAD_LIST[0];

  const handleRunCustom = () => {
    const parsed = parseCustomSequence(customText, injectChannel);
    if (parsed.length > 0) {
      onInjectCustom(parsed, false);
    }
  };

  return (
    <section className="k-panel font-mono text-xs">
      {/* Row 1: Hardware Instrument Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1d2127] bg-[#111417] px-3 py-2">
        {/* Playback & Aging Controls */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={onTogglePlay}
            className={`flex items-center gap-2 border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
              isPlaying
                ? 'border-[#f59e0b] bg-[#f59e0b]/15 text-[#fbbf24] hover:bg-[#f59e0b]/25'
                : 'border-[#4ade80] bg-[#4ade80] text-[#08090a] hover:bg-[#86efac]'
            }`}
          >
            <span>{isPlaying ? '❚❚ PAUSE' : '▶ RUN'}</span>
            <span
              className={`border px-1 text-[9px] leading-tight ${
                isPlaying
                  ? 'border-[#f59e0b]/50 text-[#f59e0b]'
                  : 'border-[#08090a]/30 bg-[#08090a]/15 text-[#08090a]'
              }`}
            >
              SPC
            </span>
          </button>

          <div className="flex items-center divide-x divide-[#252a31] border border-[#252a31] bg-[#0a0c0e] text-[11px]">
            <button
              type="button"
              onClick={() => onStep(1)}
              className="flex items-center gap-1.5 px-2 py-1 text-[#d8d8d2] hover:bg-[#171b20] hover:text-white"
              title="Step 1 access (key: .)"
            >
              <span>+1</span>
              <span className="k-kbd">.</span>
            </button>
            <button
              type="button"
              onClick={() => onStep(10)}
              className="px-2 py-1 text-[#a8aeb8] hover:bg-[#171b20] hover:text-white"
              title="Step 10 accesses"
            >
              +10
            </button>
            <button
              type="button"
              onClick={() => onStep(100)}
              className="px-2 py-1 text-[#a8aeb8] hover:bg-[#171b20] hover:text-white"
              title="Fast-forward 100 accesses"
            >
              +100
            </button>
            <button
              type="button"
              onClick={() => onStep(500)}
              className="px-2 py-1 text-[#a8aeb8] hover:bg-[#171b20] hover:text-white"
              title="Fast-forward 500 accesses"
            >
              +500
            </button>
          </div>

          <button
            type="button"
            onClick={onTriggerAging}
            className="flex items-center gap-1.5 border border-[#4ade80]/50 bg-[#4ade80]/10 px-2.5 py-1 text-[11px] font-semibold text-[#4ade80] transition-colors hover:bg-[#4ade80]/20"
            title="Run MGLRU inc_max_seq() + PTE aging walk (key: a)"
          >
            <span>STEP AGING</span>
            <span className="k-kbd">a</span>
          </button>

          <button
            type="button"
            onClick={onReset}
            className="flex items-center gap-1.5 border border-[#262b32] bg-[#0c0e11] px-2 py-1 text-[11px] text-[#9ca3af] hover:border-[#3d4450] hover:text-[#e2e2dc]"
            title="Reset simulation (key: r)"
          >
            <span>RST</span>
            <span className="k-kbd">r</span>
          </button>

          {/* Speed Rate Bank */}
          <div className="flex items-center divide-x divide-[#22262d] border border-[#22262d] bg-[#090b0d] text-[10px]">
            {SPEED_OPTIONS.map((opt) => (
              <button
                key={opt.opsPerSec}
                type="button"
                onClick={() => onChangeSpeed(opt.opsPerSec)}
                className={`px-2 py-1 transition-colors ${
                  speedOps === opt.opsPerSec
                    ? 'bg-[#21262e] font-semibold text-[#e2e2dc]'
                    : 'text-[#636a74] hover:text-[#b4bac4]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* Workload & Kernel Tunables (/proc/sys/vm/* style) */}
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <label className="flex items-center border border-[#282e36] bg-[#08090a]">
            <span className="border-r border-[#232830] px-2 py-1 text-[10px] text-[#6d7480]">
              TRACE
            </span>
            <select
              value={config.workloadId}
              onChange={(e) => onUpdateConfig({ workloadId: e.target.value as WorkloadId })}
              className="bg-[#08090a] px-2 py-1 text-[11px] text-[#e2e2dc] outline-none focus:text-white"
            >
              {WORKLOAD_LIST.map((w) => (
                <option key={w.id} value={w.id} className="bg-[#0c0e10]">
                  [{w.category}] {w.name}
                </option>
              ))}
            </select>
          </label>

          {activeWorkload.supportsZipfTheta && (
            <label className="flex items-center gap-1.5 border border-[#262b32] bg-[#08090a] px-2 py-1">
              <span className="text-[10px] text-[#8c929b]">
                θ=<span className="text-[#4ade80]">{config.zipfTheta.toFixed(2)}</span>
              </span>
              <input
                type="range"
                min={0.7}
                max={1.45}
                step={0.05}
                value={config.zipfTheta}
                onChange={(e) => onUpdateConfig({ zipfTheta: parseFloat(e.target.value) })}
                className="h-1 w-16 accent-[#4ade80]"
              />
            </label>
          )}

          {activeWorkload.supportsSwappiness && (
            <label
              className="flex items-center border border-[#f59e0b]/40 bg-[#08090a]"
              title="vm.swappiness (0..200): 0 disables anon swap-out (file-only), 60-200 balances/prioritizes anon eviction"
            >
              <span className="border-r border-[#f59e0b]/25 px-1.5 py-1 text-[10px] text-[#f59e0b]">
                vm.sw
              </span>
              <select
                value={config.swappiness}
                onChange={(e) => onUpdateConfig({ swappiness: Number(e.target.value) })}
                className="bg-[#08090a] px-1.5 py-1 text-[11px] font-semibold text-[#fbbf24] outline-none"
              >
                {[0, 1, 60, 100, 150, 200].map((sw) => (
                  <option key={sw} value={sw} className="bg-[#0c0e10]">
                    {sw === 0 ? '0 (off)' : sw}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="flex items-center border border-[#262b32] bg-[#08090a]">
            <span className="border-r border-[#232830] px-1.5 py-1 text-[10px] text-[#6d7480]">
              RAM
            </span>
            <select
              value={config.capacity}
              onChange={(e) => onUpdateConfig({ capacity: Number(e.target.value) })}
              className="bg-[#08090a] px-1.5 py-1 text-[11px] font-semibold text-[#f59e0b] outline-none"
            >
              {CAPACITY_OPTIONS.map((c) => (
                <option key={c} value={c} className="bg-[#0c0e10]">
                  {c}p
                </option>
              ))}
            </select>
          </label>

          {activeWorkload.supportsChannelSelect ? (
            <label
              className="flex items-center border border-[#262b32] bg-[#08090a]"
              title="Select IO channel for this synthetic benchmark (read() FD vs mmap PTE walk)"
            >
              <span className="border-r border-[#232830] px-1.5 py-1 text-[10px] text-[#6d7480]">
                IO
              </span>
              <select
                value={config.channelMode}
                onChange={(e) =>
                  onUpdateConfig({
                    channelMode: e.target.value as SimulatorConfig['channelMode'],
                  })
                }
                className="bg-[#08090a] px-1.5 py-1 text-[11px] text-[#38bdf8] outline-none"
              >
                <option value="auto" className="bg-[#0c0e10]">
                  auto
                </option>
                <option value="fd" className="bg-[#0c0e10]">
                  read()
                </option>
                <option value="mapped" className="bg-[#0c0e10]">
                  mmap
                </option>
                <option value="mixed" className="bg-[#0c0e10]">
                  mixed
                </option>
              </select>
            </label>
          ) : (
            <div
              className="flex items-center border border-[#232830] bg-[#090b0d]"
              title={`Fixed kernel IO path for ${activeWorkload.name}: ${activeWorkload.ioModelLabel}`}
            >
              <span className="border-r border-[#232830] px-1.5 py-1 text-[10px] text-[#6d7480]">
                IO
              </span>
              <span className="px-2 py-1 text-[10.5px] text-[#94a3b8]">
                {activeWorkload.ioModelLabel}
              </span>
            </div>
          )}

          <button
            type="button"
            onClick={() =>
              onUpdateConfig({ enableShadowRefault: !config.enableShadowRefault })
            }
            className={`border px-2 py-1 text-[10px] transition-colors ${
              config.enableShadowRefault
                ? 'border-[#38bdf8]/45 bg-[#38bdf8]/10 text-[#7dd3fc]'
                : 'border-[#262b32] bg-[#08090a] text-[#636a74]'
            }`}
            title="Toggle MGLRU non-resident shadow entries (workingset_refault)"
          >
            shadow={config.enableShadowRefault ? '1' : '0'}
          </button>

          <button
            type="button"
            onClick={() => setShowInjector((v) => !v)}
            className={`border px-2 py-1 text-[10px] transition-colors ${
              showInjector
                ? 'border-[#e2e2dc]/50 bg-[#1c2026] text-white'
                : 'border-[#262b32] bg-[#08090a] text-[#8c929b] hover:text-[#e2e2dc]'
            }`}
          >
            &gt;_ INJECT
          </button>
        </div>
      </div>

      {/* Row 2: Exact Pattern Spec + Kernel Commentary Line + Last Event Readout */}
      <div className="flex flex-col gap-1 bg-[#0c0e10] px-3 py-1.5 text-[11px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 font-semibold text-[#38bdf8]"># PATTERN:</span>
            <span className="text-[10.5px] text-[#94a3b8]">
              [{activeWorkload.category}] {activeWorkload.pattern}
            </span>
          </div>

          {lastRequest && (
            <div className="flex shrink-0 items-center gap-2 border border-[#23272e] bg-[#08090a] px-2 py-0.5 text-[10px] tabular-nums">
              <span className="text-[#666d78]">LAST</span>
              <span className="font-bold text-[#e2e2dc]">{lastRequest.label}</span>
              <span
                className={
                  lastRequest.channel === 'mapped' ? 'text-[#4ade80]' : 'text-[#38bdf8]'
                }
              >
                {lastRequest.channel === 'mapped' ? 'PT/mmap' : 'FD/read'}
              </span>
              {lastRequest.lruType === 'anon' && (
                <span className="text-[#f59e0b]">ANON</span>
              )}
            </div>
          )}
        </div>

        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 font-semibold text-[#4ade80]"># WATCH:</span>
          <span className="font-prose text-xs text-[#b7bcc4]">{activeWorkload.whatToWatch}</span>
        </div>
      </div>

      {/* Collapsible CLI Manual Injector */}
      {showInjector && (
        <div className="border-t border-[#23272e] bg-[#08090a] px-3 py-2 text-[11px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1">
              <span className="mr-1 text-[10px] text-[#4ade80]">$ touch_page</span>
              {['H01', 'H02', 'H03', 'H04', 'M01', 'C99'].map((lbl, i) => {
                const isMapped = lbl.startsWith('M');
                const isCold = lbl.startsWith('C');
                return (
                  <button
                    key={lbl}
                    type="button"
                    onClick={() =>
                      onInjectCustom(
                        [
                          {
                            pageId: isCold ? 900 + Math.floor(Math.random() * 90) : i + 1,
                            label: lbl,
                            channel: isMapped ? 'mapped' : injectChannel,
                            lruType: 'file',
                            readahead: false,
                            tag: isCold ? 'cold' : 'hot',
                            phaseLabel: 'Manual Touch',
                          },
                        ],
                        true
                      )
                    }
                    className="border border-[#2b3038] bg-[#111418] px-2 py-0.5 text-[10px] text-[#d4d4cc] hover:border-[#4ade80] hover:text-[#4ade80]"
                  >
                    {lbl}
                    {isMapped ? ':pt' : ''}
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => setInjectChannel((c) => (c === 'fd' ? 'mapped' : 'fd'))}
                className="ml-1 border border-[#f59e0b]/40 bg-[#15130d] px-2 py-0.5 text-[10px] text-[#f59e0b]"
              >
                ch={injectChannel}
              </button>
            </div>

            <div className="flex flex-1 items-center gap-1 sm:max-w-md">
              <input
                type="text"
                value={customText}
                onChange={(e) => setCustomText(e.target.value)}
                placeholder="A1 A1 B1 C1 M1:pt X1:anon"
                className="w-full border border-[#2b3038] bg-[#0e1013] px-2 py-1 text-[11px] text-[#e2e2dc] outline-none focus:border-[#4ade80]"
              />
              <button
                type="button"
                onClick={handleRunCustom}
                className="shrink-0 border border-[#4ade80]/60 bg-[#4ade80]/15 px-2.5 py-1 text-[10px] font-semibold text-[#4ade80] hover:bg-[#4ade80]/25"
              >
                ENQUEUE
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
