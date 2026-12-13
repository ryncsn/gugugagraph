# GugugaGraph

Interactive browser-native visualizer for Linux kernel & systems algorithms.

- **Live workbench**: [`https://ryncsn.github.io/gugugagraph/vmscan`](https://ryncsn.github.io/gugugagraph/vmscan)

## `[01] vmscan` — Linux Page Reclaim & Memory Eviction Lab

Compares **9 page-replacement policies** head-to-head inside isolated `LinuxMMModel` sandboxes with a simulated 2-level Page Table (`PMD → PTE`), reverse mapping (`folio_referenced()` + `lru_gen_look_around()`), forward `walk_mm()` sweeps, shadow XArrays, live physical DRAM PFN frames, and weighted MM cost accounting (`scan×1 + rmap×10 + lru_lock×10`):

- **Linux Kernel Policies**: `MGLRU-FGRD` (`61e84896` + 2-tier cold-tail RD & stalled-refault aging), `MGLRU-FG` (`29d1ecb0`, lockless 3-bit refs & proactive lazy promotion), `MGLRU (Linux 7.4)` (mainline baseline `f6d85065^`), and `CLRU` (4-list Active/Inactive + double-rmap walk).
- **Adaptive & Classical Policies**: `ARC` (OpenZFS-style `T1`/`T2` + `B1`/`B2` ghosts), `SIEVE`, `LFU`, `Plain LRU`, and `MRU`.
- **Views**:
  - `[1] MATRIX & ARENA` — Async Web Worker `12×9` benchmark heatmap (`hit%`, `miss/io%`, `est.iops`, `cost`, `lock/op`), Zipf skew & MRC sweeps, live physical RAM PFN map, and ranked live policy internals.
  - `[2] 3D RING & AGING` — Three.js 4-generation aging ring & sweeper, 2D logical hotness phase space, and `struct folio->flags` bitfield decoder.
  - `[3] OSCILLOSCOPE` — Real-time D3 traces for hit rate, rolling-64, MM `cost/op`, `lru_lock/op`, Active workingset stability, and cost breakdown.
  - `[4] PROOFS & SPEC` — Curated one-click kernel regression & proof scenarios and model trade-off documentation.

### Engine Layout (Mirrors Linux `mm/`)

```text
src/modules/memory-eviction/engine/
├── structs/           # Intrusive LruList (struct list_head) & ShadowXArray
├── mm/                # LinuxMMModel sandbox, SimulatedPageTable, VmstatTracker
└── algorithms/
    ├── clru/          # Linux 7.4 Classical 4-list LRU (folio, vmscan, workingset)
    ├── mglru_base/    # Standalone Linux 7.4 Mainline MGLRU
    ├── mglru_fg/      # Standalone MGLRU-FG (v9, 29d1ecb0)
    ├── mglru_fg_rd/   # Refault-Distance patch layer on top of mglru_fg/
    └── arc.ts, sieve.ts, lfu.ts, plainLru.ts, mru.ts
```

Deliberate single-threaded simplifications (documented in code & UI): fixed 4 KiB order-0 folios with 1-for-1 reclaim, RAM presets `{64, 128, 256}` pages with fixed `MIN_LRU_BATCH = 16`, no `folio_batch` drain delay, flat `6× RAM` shadow XArray, no Bloom filters, and no `madvise()` (`MADV_*`) VMA advice hints.

## Local Development

```bash
npm install
npm run dev       # http://127.0.0.1:5173/vmscan
npm test          # Vitest kernel-fidelity & fairness suite
npm run build     # Type-check + production bundle
```
