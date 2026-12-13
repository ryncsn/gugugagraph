import { describe, expect, it } from 'vitest';
import { ALGO_META, ALL_ALGO_IDS, createAlgorithm } from '../algorithms';
import { ArcAlgorithm } from '../algorithms/arc';
import { ClruAlgorithm } from '../algorithms/clru';
import { LfuAlgorithm } from '../algorithms/lfu';
import { MglruBaseAlgorithm } from '../algorithms/mglru_base';
import { lruTierFromRefsFg, MglruFgAlgorithm } from '../algorithms/mglru_fg';
import { createFgLruvec, FG_GEN_LIST, LRU_GEN_FILE, type FgPolicyState } from '../algorithms/mglru_fg/state';
import { evict_folios } from '../algorithms/mglru_fg/vmscan';
import { lru_gen_from_seq } from '../algorithms/mglru_fg/mm_inline';
import { MglruFgRdAlgorithm } from '../algorithms/mglru_fg_rd';
import { MruAlgorithm } from '../algorithms/mru';
import { PlainLruAlgorithm } from '../algorithms/plainLru';
import { SieveAlgorithm } from '../algorithms/sieve';
import { LinuxMMModel } from '../mm';
import { runCapacitySweep, runHeadToHeadBenchmark, runZipfSweep } from '../simulator';
import { parseCustomSequence, WORKLOAD_LIST, WorkloadStream } from '../workloads';

describe('MGLRU-FG tier, promotion, and aging invariants', () => {
  it('maps refs 0..7 to tiers matching kernel fls(refs - 1)', () => {
    expect(lruTierFromRefsFg(0)).toBe(0);
    expect(lruTierFromRefsFg(1)).toBe(0);
    expect(lruTierFromRefsFg(2)).toBe(1);
    expect(lruTierFromRefsFg(3)).toBe(2);
    expect(lruTierFromRefsFg(4)).toBe(2);
    expect(lruTierFromRefsFg(5)).toBe(3);
    expect(lruTierFromRefsFg(6)).toBe(3);
    expect(lruTierFromRefsFg(7)).toBe(3);
  });

  it('promotes FD folio lazily on expiring gen and on refs overflow (7 -> 3)', () => {
    const fg = new MglruFgAlgorithm(16);
    fg.access({ step: 1, pageId: 1, label: 'P01', channel: 'fd', tag: 'hot' });
    let snap = fg.getVisualSnapshot();
    let f = snap.generations.flatMap((g) => g.folios).find((x) => x.pageId === 1)!;
    expect(f.refs).toBe(1);
    expect(f.flagAge).toBe(0);

    // 2nd FD access on expiring gen (minSeq) -> lazy promote to gen 1, refs=2
    const ev2 = fg.access({ step: 2, pageId: 1, label: 'P01', channel: 'fd', tag: 'hot' });
    expect(ev2.outcome).toBe('hit_promote');
    snap = fg.getVisualSnapshot();
    f = snap.generations.flatMap((g) => g.folios).find((x) => x.pageId === 1)!;
    expect(f.refs).toBe(2);
    expect(f.flagAge).toBe(1);
    expect(f.lazyPromoted).toBe(true);

    // 3rd FD access (still in expiring gen minSeq+1) -> lazy promote to gen 2, refs=3 (Active!)
    const ev3 = fg.access({ step: 3, pageId: 1, label: 'P01', channel: 'fd', tag: 'hot' });
    expect(ev3.outcome).toBe('hit_promote');
    snap = fg.getVisualSnapshot();
    f = snap.generations.flatMap((g) => g.folios).find((x) => x.pageId === 1)!;
    expect(f.refs).toBe(3);
    expect(f.flagAge).toBe(2);
    expect(f.activeMetric).toBe(true);

    // Non-expiring, non-max gen 2: refs 3 -> 4 -> 5 -> 6 -> 7 -> 8 (overflow to gen 3, refs=3)
    for (let k = 0; k < 4; k++) {
      fg.access({ step: 5 + k, pageId: 1, label: 'P01', channel: 'fd', tag: 'hot' });
    }
    snap = fg.getVisualSnapshot();
    f = snap.generations.flatMap((g) => g.folios).find((x) => x.pageId === 1)!;
    expect(f.refs).toBe(7);

    const evOverflow = fg.access({ step: 10, pageId: 1, label: 'P01', channel: 'fd', tag: 'hot' });
    expect(evOverflow.outcome).toBe('hit_overflow_promote');
    snap = fg.getVisualSnapshot();
    f = snap.generations.flatMap((g) => g.folios).find((x) => x.pageId === 1)!;
    expect(f.refs).toBe(3);
    expect(f.flagAge).toBe(3);
  });

  it('collects sticky PTE A-bits during aging walk and promotes mapped pages', () => {
    const fg = new MglruFgAlgorithm(16);
    fg.access({ step: 1, pageId: 10, label: 'M10', channel: 'mapped', tag: 'hot' });
    // First aging walk sees A=1 (refs 0->1, defers from minSeq to minSeq+1)
    fg.triggerAging(2, 'walk1');
    let f = fg.getVisualSnapshot().generations.flatMap((g) => g.folios).find((x) => x.pageId === 10)!;
    expect(f.refs).toBe(1);
    expect(f.pteAccessed).toBe(false);

    // Second mapped hit sets A=1 again; aging walk promotes straight to max_gen (refs=2)
    fg.access({ step: 3, pageId: 10, label: 'M10', channel: 'mapped', tag: 'hot' });
    fg.triggerAging(4, 'walk2');
    const snap = fg.getVisualSnapshot();
    f = snap.generations.flatMap((g) => g.folios).find((x) => x.pageId === 10)!;
    expect(f.refs).toBe(2);
    expect(f.pteAccessed).toBe(false);
    expect(f.flagGen).toBe((snap.maxSeq - 1) % 4); // jumped to max_gen right before max_seq++
  });
});

describe('Individual replacement algorithm semantics', () => {
  it('CLRU matches Linux filemap_read, folio_mark_accessed, and FOLIOREF_RECLAIM', () => {
    const clru = new ClruAlgorithm(4);
    // 1st FD read() (filemap_read -> folio_mark_accessed): enters INACTIVE_FILE with R=1
    clru.access({ step: 1, pageId: 1, label: 'P1', channel: 'fd', tag: 'hot' });
    expect(clru.getVisualSnapshot().inactive[0].referenced).toBe(true);
    // 2nd FD read() while on Inactive: promotes to ACTIVE_FILE(R=0)
    clru.access({ step: 2, pageId: 1, label: 'P1', channel: 'fd', tag: 'hot' });
    expect(clru.getVisualSnapshot().active.length).toBe(1);
    expect(clru.getVisualSnapshot().active[0].referenced).toBe(false);
    // 3rd FD read() on Active: sets R=1
    clru.access({ step: 3, pageId: 1, label: 'P1', channel: 'fd', tag: 'hot' });
    expect(clru.getVisualSnapshot().active[0].referenced).toBe(true);

    // 1-shot cold FD reads enter Inactive(R=1) and are EVICTED at Inactive tail (FOLIOREF_RECLAIM)
    clru.access({ step: 4, pageId: 2, label: 'C2', channel: 'fd', tag: 'cold' });
    clru.access({ step: 5, pageId: 3, label: 'C3', channel: 'fd', tag: 'cold' });
    clru.access({ step: 6, pageId: 4, label: 'C4', channel: 'fd', tag: 'cold' });
    const ev = clru.access({ step: 7, pageId: 5, label: 'C5', channel: 'fd', tag: 'cold' });
    expect(ev.evictedPageId).toBe(2);
  });

  it('enforces fixed mixed IO channels on kernel_build, sqlite_grep, and photo_album regardless of channelMode', () => {
    const buildStream = new WorkloadStream({
      workloadId: 'kernel_build',
      capacity: 24,
      channelMode: 'fd', // must be ignored on fixed-IO workload
      seed: 123,
    });
    let anonSeen = 0;
    let execSeen = 0;
    let fileReadSeen = 0;
    for (let i = 0; i < 400; i++) {
      const req = buildStream.next();
      if (req.lruType === 'anon') {
        expect(req.channel).toBe('mapped');
        anonSeen++;
      } else if (req.tag === 'exec') {
        expect(req.channel).toBe('mapped');
        execSeen++;
      } else {
        expect(req.channel).toBe('fd');
        fileReadSeen++;
      }
    }
    expect(anonSeen).toBeGreaterThan(50);
    expect(execSeen).toBeGreaterThan(10);
    expect(fileReadSeen).toBeGreaterThan(100);

    const sqliteStream = new WorkloadStream({
      workloadId: 'sqlite_grep',
      capacity: 24,
      channelMode: 'mapped', // must be ignored on fixed-IO workload
      seed: 123,
    });
    for (let i = 0; i < 100; i++) {
      expect(sqliteStream.next().channel).toBe('fd');
    }

    // photo_album: UI/bitmap anon is always PTE ('mapped'), app exec is always 'mapped',
    // thumbnails & full-res photo streams are always 'fd' — even if channelMode='mapped' is passed!
    const album = new WorkloadStream({
      workloadId: 'photo_album',
      capacity: 24,
      channelMode: 'mapped',
    });
    let albumAnon = 0;
    let albumExec = 0;
    let albumThumbFd = 0;
    let albumPhotoScanFd = 0;
    const seenPhases = new Set<string>();
    const seenAlbums = new Set<string>();
    for (let i = 0; i < 650; i++) {
      const req = album.next();
      if (req.phaseLabel) {
        const albumMatch = req.phaseLabel.match(/Album #\d+/);
        if (albumMatch) seenAlbums.add(albumMatch[0]);
        if (req.phaseLabel.includes('Grid Scroll')) seenPhases.add('grid');
        if (req.phaseLabel.includes('Full-Res Swipe')) seenPhases.add('viewer');
        if (req.phaseLabel.includes('Swipe Back')) seenPhases.add('swipe_back');
      }
      if (req.lruType === 'anon') {
        expect(req.channel).toBe('mapped');
        albumAnon++;
      } else if (req.tag === 'exec') {
        expect(req.channel).toBe('mapped');
        albumExec++;
      } else {
        expect(req.channel).toBe('fd');
        if (req.tag === 'scan') {
          expect(req.readahead).toBe(true);
          albumPhotoScanFd++;
        } else {
          albumThumbFd++;
        }
      }
    }
    expect(albumAnon).toBeGreaterThan(60);
    expect(albumExec).toBeGreaterThan(20);
    expect(albumThumbFd).toBeGreaterThan(100);
    expect(albumPhotoScanFd).toBeGreaterThan(60);
    expect(seenPhases.has('grid')).toBe(true);
    expect(seenPhases.has('viewer')).toBe(true);
    expect(seenPhases.has('swipe_back')).toBe(true);
    expect(seenAlbums.size).toBeGreaterThanOrEqual(2);
  });

  it('ARC adapts target p on B1 and B2 ghost hits', () => {
    const arc = new ArcAlgorithm(3);
    // Insert 1, 2, 3 then hit 2 (promotes 2 -> T2 so |T1|=2 < C and REPLACE populates B1)
    arc.access({ step: 1, pageId: 1, label: 'P1', channel: 'fd', tag: 'cold' });
    arc.access({ step: 2, pageId: 2, label: 'P2', channel: 'fd', tag: 'hot' });
    arc.access({ step: 3, pageId: 3, label: 'P3', channel: 'fd', tag: 'cold' });
    arc.access({ step: 4, pageId: 2, label: 'P2', channel: 'fd', tag: 'hot' });
    // Now T1=[3, 1], T2=[2]. Miss 4 -> REPLACE evicts 1 from T1 into B1!
    arc.access({ step: 5, pageId: 4, label: 'P4', channel: 'fd', tag: 'cold' });
    expect(arc.getVisualSnapshot().b1.some((n) => n.pageId === 1)).toBe(true);
    const pBefore = arc.getVisualSnapshot().p;
    // Ghost hit on 1 in B1 increases p (favoring recency)
    const ev = arc.access({ step: 6, pageId: 1, label: 'P1', channel: 'fd', tag: 'cold' });
    expect(ev.outcome).toBe('refault');
    expect(arc.getVisualSnapshot().p).toBeGreaterThan(pBefore);
  });

  it('SIEVE marks visited in place and sweeps hand past visited items', () => {
    const sieve = new SieveAlgorithm(3);
    sieve.access({ step: 1, pageId: 1, label: 'P1', channel: 'fd', tag: 'hot' });
    sieve.access({ step: 2, pageId: 2, label: 'P2', channel: 'fd', tag: 'cold' });
    sieve.access({ step: 3, pageId: 3, label: 'P3', channel: 'fd', tag: 'cold' });
    // Hit oldest item P1 -> visited=true in place
    sieve.access({ step: 4, pageId: 1, label: 'P1', channel: 'fd', tag: 'hot' });
    expect(sieve.getVisualSnapshot().entries[2].visited).toBe(true);
    // Miss P4 -> hand skips P1 (clears V=0) and evicts P2!
    const ev = sieve.access({ step: 5, pageId: 4, label: 'P4', channel: 'fd', tag: 'cold' });
    expect(ev.evictedPageId).toBe(2);
    expect(sieve.getVisualSnapshot().entries.some((e) => e.pageId === 1)).toBe(true);
  });

  it('LFU, Plain LRU, and MRU follow exact eviction order', () => {
    const lfu = new LfuAlgorithm(2);
    lfu.access({ step: 1, pageId: 1, label: 'P1', channel: 'fd', tag: 'hot' });
    lfu.access({ step: 2, pageId: 1, label: 'P1', channel: 'fd', tag: 'hot' });
    lfu.access({ step: 3, pageId: 2, label: 'P2', channel: 'fd', tag: 'cold' });
    const lfuEv = lfu.access({ step: 4, pageId: 3, label: 'P3', channel: 'fd', tag: 'cold' });
    expect(lfuEv.evictedPageId).toBe(2);

    const lru = new PlainLruAlgorithm(2);
    lru.access({ step: 1, pageId: 1, label: 'P1', channel: 'fd', tag: 'cold' });
    lru.access({ step: 2, pageId: 2, label: 'P2', channel: 'fd', tag: 'cold' });
    expect(lru.access({ step: 3, pageId: 3, label: 'P3', channel: 'fd', tag: 'cold' }).evictedPageId).toBe(1);

    const mru = new MruAlgorithm(2);
    mru.access({ step: 1, pageId: 1, label: 'P1', channel: 'fd', tag: 'cold' });
    mru.access({ step: 2, pageId: 2, label: 'P2', channel: 'fd', tag: 'cold' });
    expect(mru.access({ step: 3, pageId: 3, label: 'P3', channel: 'fd', tag: 'cold' }).evictedPageId).toBe(2);
  });

  it('never exceeds capacity across all 9 algorithms on all workloads', () => {
    const cap = 20;
    for (const wl of WORKLOAD_LIST) {
      const algos = ALL_ALGO_IDS.map((id) => createAlgorithm(id, cap));
      const stream = new WorkloadStream({ workloadId: wl.id, capacity: cap, seed: 42 });
      for (let s = 0; s < 350; s++) {
        const req = stream.next();
        for (const algo of algos) {
          algo.access(req);
          const m = algo.getMetrics();
          expect(m.activeCount + m.inactiveCount).toBeLessThanOrEqual(cap);
        }
      }
    }
  });

  it('parses custom user page sequences with FD and PT channel tags', () => {
    const seq = parseCustomSequence('A1 A1 M2:pt 5');
    expect(seq.length).toBe(4);
    expect(seq[0].pageId).toBe(seq[1].pageId);
    expect(seq[2].channel).toBe('mapped');
    expect(seq[3].label).toBe('P05');
  });
});

describe('Empirical workload behavior & sweeps verification', () => {
  it('matches expected production-like relative strengths across all workloads', () => {
    const rows = runHeadToHeadBenchmark(
      WORKLOAD_LIST.map((w) => w.id),
      128,
      3000,
      true,
      100
    );
    const byId = Object.fromEntries(rows.map((r) => [r.workloadId, r]));

    console.table(
      rows.map((r) => {
        const ioDelta =
          r.missRates.mglru_base > 0
            ? ((r.missRates.mglru_fg - r.missRates.mglru_base) / r.missRates.mglru_base) * 100
            : 0;
        const iopsDelta =
          r.effectiveIops.mglru_base > 0
            ? ((r.effectiveIops.mglru_fg - r.effectiveIops.mglru_base) /
                r.effectiveIops.mglru_base) *
              100
            : 0;
        return {
          workload: r.workloadId,
          'MGLRU-FGRD': (r.hitRates.mglru_fg_rd * 100).toFixed(1) + '%',
          'MGLRU-FG': (r.hitRates.mglru_fg * 100).toFixed(1) + '%',
          Base: (r.hitRates.mglru_base * 100).toFixed(1) + '%',
          CLRU: (r.hitRates.clru * 100).toFixed(1) + '%',
          ARC: (r.hitRates.arc * 100).toFixed(1) + '%',
          SIEVE: (r.hitRates.sieve * 100).toFixed(1) + '%',
          LFU: (r.hitRates.lfu * 100).toFixed(1) + '%',
          LRU: (r.hitRates.plain_lru * 100).toFixed(1) + '%',
          MRU: (r.hitRates.mru * 100).toFixed(1) + '%',
          'IO Δ': `${ioDelta >= 0 ? '+' : ''}${ioDelta.toFixed(1)}%`,
          'IOPS Δ': `${iopsDelta >= 0 ? '+' : ''}${iopsDelta.toFixed(1)}%`,
        };
      })
    );

    expect(byId.zipf_fio.hitRates.mglru_fg).toBeGreaterThan(byId.zipf_fio.hitRates.plain_lru);
    expect(byId.zipf_fio.hitRates.mglru_fg).toBeGreaterThan(byId.zipf_fio.hitRates.mglru_base);
    expect(byId.zipf_fio.hitRates.mglru_fg).toBeGreaterThan(byId.zipf_fio.hitRates.clru);
    expect(byId.sqlite_grep.hitRates.mglru_fg).toBeGreaterThan(byId.sqlite_grep.hitRates.mglru_base);
    expect(byId.sqlite_grep.hitRates.mglru_fg).toBeGreaterThan(byId.sqlite_grep.hitRates.plain_lru + 0.08);
    expect(byId.kernel_build.hitRates.mglru_fg).toBeGreaterThan(byId.kernel_build.hitRates.mglru_base + 0.02);
    expect(byId.kernel_build.hitRates.mglru_fg).toBeGreaterThan(byId.kernel_build.hitRates.clru);
    expect(byId.photo_album.hitRates.mglru_fg).toBeGreaterThan(byId.photo_album.hitRates.mglru_base);
    expect(byId.photo_album.hitRates.mglru_fg).toBeGreaterThan(byId.photo_album.hitRates.clru);
    expect(byId.photo_album.hitRates.mglru_fg).toBeGreaterThan(byId.photo_album.hitRates.plain_lru);
    expect(byId.photo_album.hitRates.mglru_fg).toBeGreaterThan(byId.photo_album.hitRates.lfu);
    expect(byId.ycsb_compaction.hitRates.mglru_fg).toBeGreaterThan(byId.ycsb_compaction.hitRates.clru);
    expect(byId.stall_lru_shift.hitRates.mglru_fg).toBeGreaterThan(byId.stall_lru_shift.hitRates.lfu);
    expect(byId.cyclic_loop.hitRates.plain_lru).toBeLessThan(0.02);
    expect(byId.cyclic_loop.hitRates.mru).toBeGreaterThan(0.75);

    const zipf = runZipfSweep(64, [0.8, 1.2], 600);
    expect(zipf[1].hitRates.mglru_fg).toBeGreaterThan(zipf[0].hitRates.mglru_fg);

    const mrc = runCapacitySweep('zipf_fio', [64, 128], 600);
    expect(mrc[1].hitRates.mglru_fg).toBeGreaterThan(mrc[0].hitRates.mglru_fg);
  });

  it('fixes Baseline MGLRU active_file under-reporting on FD workloads', () => {
    const fg = new MglruFgAlgorithm(64);
    const base = new MglruBaseAlgorithm(64);
    const stream = new WorkloadStream({ workloadId: 'zipf_fio', capacity: 64, zipfTheta: 1.1 });
    for (let i = 0; i < 1600; i++) {
      const req = stream.next();
      fg.access(req);
      base.access(req);
    }
    expect(fg.getMetrics().activeRatio).toBeGreaterThan(0.2);
    expect(base.getMetrics().activeRatio).toBeLessThan(fg.getMetrics().activeRatio);
  });

  it('defers mapped PTE hits to eviction-time rmap on ARC, SIEVE, LFU, Plain LRU, MRU, and CLRU', () => {
    const rmapAlgos = [
      new ClruAlgorithm(3),
      new ArcAlgorithm(3),
      new SieveAlgorithm(3),
      new LfuAlgorithm(3),
      new PlainLruAlgorithm(3),
      new MruAlgorithm(3),
    ];

    for (const algo of rmapAlgos) {
      algo.access({ step: 1, pageId: 1, label: 'M1', channel: 'mapped', lruType: 'anon', tag: 'hot' });
      const hitEv = algo.access({
        step: 2,
        pageId: 1,
        label: 'M1',
        channel: 'mapped',
        lruType: 'anon',
        tag: 'hot',
      });
      // Hardware TLB/MMU hit sets sticky PTE A=1 only: zero software hit locks!
      expect(hitEv.outcome).toBe('hit_pte_mark');
      expect(algo.getMetrics().hitLockAcquires).toBe(0);
    }
  });

  it('tracks lru_lock + rmap contention accurately and shows MGLRU-FG walk_mm + lazy promotion wins', () => {
    const rows = runHeadToHeadBenchmark(['zipf_fio', 'kernel_build', 'photo_album'], 128, 3000, true, 100);
    console.table(
      rows.map((r) => ({
        workload: r.workloadId,
        FG_lck: r.lockRates.mglru_fg.toFixed(2),
        Base_lck: r.lockRates.mglru_base.toFixed(2),
        CLRU_lck: r.lockRates.clru.toFixed(2),
        ARC_lck: r.lockRates.arc.toFixed(2),
        SIEVE_lck: r.lockRates.sieve.toFixed(2),
        LFU_lck: r.lockRates.lfu.toFixed(2),
        LRU_lck: r.lockRates.plain_lru.toFixed(2),
        FG_hitLck: r.hitLockAcquires.mglru_fg,
        CLRU_hitLck: r.hitLockAcquires.clru,
        LRU_hitLck: r.hitLockAcquires.plain_lru,
      }))
    );

    for (const row of rows) {
      // Lockless hit paths: 0 lru_lock acquisitions on cache hits
      expect(row.hitLockAcquires.mglru_fg_rd).toBe(0);
      expect(row.hitLockAcquires.mglru_fg).toBe(0);
      expect(row.hitLockAcquires.mglru_base).toBe(0);
      expect(row.hitLockAcquires.sieve).toBe(0);

      // CLRU acquires lru_lock on FD folio_activate(); Plain LRU/ARC/LFU lock every FD hit
      expect(row.hitLockAcquires.clru).toBeGreaterThan(0);
      expect(row.hitLockAcquires.plain_lru).toBeGreaterThan(row.hitLockAcquires.clru);
      expect(row.hitLockAcquires.arc).toBeGreaterThan(row.hitLockAcquires.clru);
      expect(row.hitLockAcquires.lfu).toBeGreaterThan(row.hitLockAcquires.clru);

      // Pure lru_lock/op: MGLRU-FG beats Mainline MGLRU, CLRU, ARC, LFU, and Plain LRU
      expect(row.lockRates.mglru_fg).toBeLessThan(row.lockRates.mglru_base);
      expect(row.lockRates.mglru_fg).toBeLessThan(row.lockRates.clru);
      expect(row.lockRates.mglru_fg).toBeLessThan(row.lockRates.plain_lru * 0.82);
      expect(row.lockRates.mglru_fg).toBeLessThan(row.lockRates.arc * 0.86);
    }

    // On kernel_build & photo_album (heavy anon/exec PTEs), MGLRU-FG walk_mm() beats SIEVE's
    // eviction-time rmap walks on total MM cost (scan×1 + rmap×10 + lru_lock×10), while lock/op
    // fairly reflects pure lru_lock acquires without double-counting rmap walks!
    const kb = rows.find((r) => r.workloadId === 'kernel_build')!;
    const pa = rows.find((r) => r.workloadId === 'photo_album')!;
    expect(kb.costPerOp.mglru_fg).toBeLessThan(kb.costPerOp.sieve);
    expect(pa.costPerOp.mglru_fg).toBeLessThan(pa.costPerOp.sieve);
  });
});

describe('LinuxMMModel sandbox architecture invariants', () => {
  it('runs every policy inside its own LinuxMMModel sandbox matching ALGO_META hook capabilities', () => {
    for (const id of ALL_ALGO_IDS) {
      const instance = createAlgorithm(id, 12, { enableShadowRefault: true });
      expect(instance).toBeInstanceOf(LinuxMMModel);
      const mm = instance as LinuxMMModel;
      const meta = ALGO_META[id];

      expect(mm.supportsWalkMm).toBe(meta.pteCollectMode === 'walk_mm + rmap');
      expect(mm.usesShadowXarray).toBe(meta.shadowMode === 'XArray');

      // Only MGLRU-FG-RD, MGLRU-FG, and Mainline MGLRU opt into walk_mm()
      if (id === 'mglru_fg_rd' || id === 'mglru_fg' || id === 'mglru_base') {
        expect(mm.supportsWalkMm).toBe(true);
      } else {
        expect(mm.supportsWalkMm).toBe(false);
      }
    }
  });

  it('discards Linux XArray shadows on non-kernel policies while tracking them on kernel policies', () => {
    const stream = new WorkloadStream({ workloadId: 'zipf_fio', capacity: 8, channelMode: 'fd' });
    const reqs = Array.from({ length: 80 }, () => stream.next());

    for (const id of ALL_ALGO_IDS) {
      const mmWithShadow = createAlgorithm(id, 8, { enableShadowRefault: true }) as LinuxMMModel;
      const mmNoShadow = createAlgorithm(id, 8, { enableShadowRefault: false }) as LinuxMMModel;
      for (const req of reqs) {
        mmWithShadow.access(req);
        mmNoShadow.access(req);
      }

      expect(mmNoShadow.shadowCount).toBe(0);
      if (mmWithShadow.usesShadowXarray) {
        expect(mmWithShadow.shadowCount).toBeGreaterThan(0);
      } else {
        expect(mmWithShadow.shadowCount).toBe(0);
      }
    }
  });

  it('clears agedThisStep on mapped hardware PTE hits immediately following an aging sweep', () => {
    const fg = new MglruFgAlgorithm(8);
    const base = new MglruBaseAlgorithm(8);
    fg.access({ step: 1, pageId: 1, label: 'M1', channel: 'mapped', lruType: 'anon', tag: 'hot' });
    base.access({ step: 1, pageId: 1, label: 'M1', channel: 'mapped', lruType: 'anon', tag: 'hot' });

    fg.triggerAging(2, 'test');
    base.triggerAging(2, 'test');
    expect(fg.getVisualSnapshot().agedThisStep).toBe(true);
    expect(base.getVisualSnapshot().agedThisStep).toBe(true);

    // Hardware mapped PTE hit bypasses onFdHit, yet onStepStart must still clear agedThisStep
    const evFg = fg.access({ step: 3, pageId: 1, label: 'M1', channel: 'mapped', lruType: 'anon', tag: 'hot' });
    const evBase = base.access({ step: 3, pageId: 1, label: 'M1', channel: 'mapped', lruType: 'anon', tag: 'hot' });
    expect(evFg.outcome).toBe('hit_pte_mark');
    expect(evBase.outcome).toBe('hit_pte_mark');
    expect(fg.getVisualSnapshot().agedThisStep).toBe(false);
    expect(base.getVisualSnapshot().agedThisStep).toBe(false);
  });

  it('simulates 2-level Page Table (PMD->PTE), MGLRU lru_gen_look_around(), and CLRU double rmap walk at RAM=128p', () => {
    const fg = new MglruFgAlgorithm(128, { enableShadowRefault: true, swappiness: 100 });
    const clru = new ClruAlgorithm(128, { enableShadowRefault: true, swappiness: 100 });
    const lru = new PlainLruAlgorithm(128, { enableShadowRefault: true, swappiness: 100 });

    const stream = new WorkloadStream({ workloadId: 'kernel_build', capacity: 128 });
    for (let i = 0; i < 2400; i++) {
      const req = stream.next();
      fg.access(req);
      clru.access(req);
      lru.access(req);
    }

    const mFg = fg.getMetrics();
    const mClru = clru.getMetrics();
    const mLru = lru.getMetrics();

    // Simulated Page Table holds mapped PTEs grouped into PMDs
    expect(mFg.pmdCount).toBeGreaterThan(0);
    expect(mFg.mappedPtes).toBeGreaterThan(0);

    // MGLRU-FG uses forward walk_mm() + PMD lru_gen_look_around() and incurs far fewer rmap walks
    expect(mFg.ptWalkYoung).toBeGreaterThan(0);
    expect(mFg.lookaroundHits).toBeGreaterThan(0);

    // CLRU tracks its own double rmap walk privately (shrink_active_list + shrink_inactive_list)
    const clruSnap = clru.getVisualSnapshot();
    expect(clruSnap.shrinkActiveRmapWalks).toBeGreaterThan(0);
    expect(clruSnap.shrinkInactiveRmapWalks).toBeGreaterThan(0);
    expect(clruSnap.shrinkActiveRmapWalks + clruSnap.shrinkInactiveRmapWalks).toBe(mClru.rmapWalks);
    expect(mClru.lookaroundHits).toBe(0);
    expect(mClru.ptWalkYoung).toBe(0);

    // MGLRU-FG cuts total rmap walks significantly vs CLRU & Plain LRU
    expect(mFg.rmapWalks).toBeLessThan(mClru.rmapWalks * 0.65);
    expect(mFg.rmapWalks).toBeLessThan(mLru.rmapWalks * 0.65);
  });

  it('decouples doubly-linked LruLists and enforces weighted LinuxMMModel costScore (scan=1, rmap=10, lock=10)', () => {
    const algos = Object.fromEntries(
      ALL_ALGO_IDS.map((id) => [
        id,
        createAlgorithm(id, 128, { enableShadowRefault: true, swappiness: 100 }) as LinuxMMModel,
      ])
    );

    // Verify expected LruList topology registered in LinuxMMModel
    expect(algos.mglru_fg_rd.listCount).toBe(8);
    expect(algos.mglru_fg.listCount).toBe(8);
    expect(algos.mglru_base.listCount).toBe(8);
    expect(algos.clru.listCount).toBe(4);
    expect(algos.arc.listCount).toBe(2);
    expect(algos.sieve.listCount).toBe(1);
    expect(algos.lfu.listCount).toBe(1);
    expect(algos.plain_lru.listCount).toBe(1);
    expect(algos.mru.listCount).toBe(1);

    const stream = new WorkloadStream({ workloadId: 'kernel_build', capacity: 128 });
    for (let i = 0; i < 2000; i++) {
      const req = stream.next();
      for (const id of ALL_ALGO_IDS) algos[id].access(req);
    }

    // Verify exact weighted costScore formula on every policy
    for (const id of ALL_ALGO_IDS) {
      const m = algos[id].getMetrics();
      const expected = (m.scanned + m.refilled + m.ptScans) * 1 + m.rmapWalks * 10 + m.lockAcquires * 10;
      expect(m.costScore).toBe(expected);
      expect(m.costPerOp).toBeCloseTo(expected / m.accesses, 6);
    }

    // CLRU tracks PGREFILL (Active->Inactive demotion scans)
    expect(algos.clru.getMetrics().refilled).toBeGreaterThan(0);

    // List-backed LFU pays O(N) scan cost per eviction -> dramatically highest pgscan & costScore!
    expect(algos.lfu.getMetrics().scanned).toBeGreaterThan(algos.mglru_fg.getMetrics().scanned * 20);
    expect(algos.lfu.getMetrics().costScore).toBeGreaterThan(algos.mglru_fg.getMetrics().costScore * 4);

    // MGLRU-FG & MGLRU-FG-RD achieve lower total Cost Score than all non-FG algorithms on kernel_build @ 128p
    const fgCost = algos.mglru_fg.getMetrics().costScore;
    const fgRdCost = algos.mglru_fg_rd.getMetrics().costScore;
    for (const id of ALL_ALGO_IDS) {
      if (id !== 'mglru_fg' && id !== 'mglru_fg_rd') {
        expect(fgCost).toBeLessThan(algos[id].getMetrics().costScore);
        expect(fgRdCost).toBeLessThan(algos[id].getMetrics().costScore);
      }
    }
  });

  it('maintains separate Anon and File lists on Linux policies and evicts Anon according to swappiness', () => {
    const fg = new MglruFgAlgorithm(128, { enableShadowRefault: true, swappiness: 100 });
    const base = new MglruBaseAlgorithm(128, { enableShadowRefault: true, swappiness: 100 });
    const clru = new ClruAlgorithm(128, { enableShadowRefault: true, swappiness: 100 });

    const stream = new WorkloadStream({ workloadId: 'kernel_build', capacity: 128 });
    for (let i = 0; i < 1500; i++) {
      const req = stream.next();
      fg.access(req);
      base.access(req);
      clru.access(req);
    }

    // 1. All three actively evict both Anon (swap-out) and File pages under swappiness=100
    for (const algo of [fg, base, clru]) {
      const m = algo.getMetrics();
      expect(m.anonEvictions).toBeGreaterThan(50);
      expect(m.fileEvictions).toBeGreaterThan(200);
      expect(m.anonEvictions + m.fileEvictions).toBe(m.evictions);
      expect(m.anonResident + m.fileResident).toBe(128);
    }

    // 2. Snapshots expose strictly disjoint FILE vs ANON lists
    for (const snap of [fg.getVisualSnapshot(), base.getVisualSnapshot()]) {
      const fileFolios = snap.fileGenerations.flatMap((g) => g.folios);
      const anonFolios = snap.anonGenerations.flatMap((g) => g.folios);
      expect(fileFolios.length).toBe(snap.fileCount);
      expect(anonFolios.length).toBe(snap.anonCount);
      expect(fileFolios.length + anonFolios.length).toBe(128);
      expect(fileFolios.every((f) => f.lruType === 'file')).toBe(true);
      expect(anonFolios.every((f) => f.lruType === 'anon')).toBe(true);
    }

    const clruSnap = clru.getVisualSnapshot();
    const clruFile = [...clruSnap.activeFile, ...clruSnap.inactiveFile];
    const clruAnon = [...clruSnap.activeAnon, ...clruSnap.inactiveAnon];
    expect(clruFile.length + clruAnon.length).toBe(128);
    expect(clruFile.every((f) => f.lruType === 'file')).toBe(true);
    expect(clruAnon.every((f) => f.lruType === 'anon')).toBe(true);

    // 3. With swappiness=0 (no swap) and anon < capacity, Linux policies evict 0 anon pages
    const fgNoSwap = new MglruFgAlgorithm(64, { enableShadowRefault: true, swappiness: 0 });
    const baseNoSwap = new MglruBaseAlgorithm(64, { enableShadowRefault: true, swappiness: 0 });
    const clruNoSwap = new ClruAlgorithm(64, { enableShadowRefault: true, swappiness: 0 });
    let step = 1;
    for (let a = 1; a <= 24; a++) {
      const req = { step: step++, pageId: 1000 + a, label: `A${a}`, channel: 'mapped' as const, lruType: 'anon' as const, tag: 'hot' as const };
      fgNoSwap.access(req);
      baseNoSwap.access(req);
      clruNoSwap.access(req);
    }
    for (let f = 1; f <= 160; f++) {
      const req = { step: step++, pageId: f, label: `F${f}`, channel: 'fd' as const, lruType: 'file' as const, tag: 'scan' as const };
      fgNoSwap.access(req);
      baseNoSwap.access(req);
      clruNoSwap.access(req);
    }
    for (const algo of [fgNoSwap, baseNoSwap, clruNoSwap]) {
      const m = algo.getMetrics();
      expect(m.anonEvictions).toBe(0);
      expect(m.anonResident).toBe(24);
      expect(m.fileEvictions).toBeGreaterThan(80);
    }
  });

  it('enforces MGLRU-FG evict_folios refs<=2 putback cap, PageTable isMapped(), and steady-state ramp subtraction', () => {
    // 1. MGLRU-FG evict_folios() putback (29d1ecb09844:mm/vmscan.c:5349) caps rescued mapped refs to LRU_REFS_WORKINGSET (2)
    //    AND `isMapped()` recognizes a folio mapped in SimulatedPageTable even if its last access was via `fd`!
    const fg = new MglruFgAlgorithm(4, { enableShadowRefault: true, swappiness: 100 });
    // Fault in M10 via mmap (enters min_seq=0, refs=0, pteYoung=true), then read via fd once (refs=1, stays in min_seq=0!)
    fg.access({ step: 1, pageId: 10, label: 'M10', channel: 'mapped', lruType: 'file', tag: 'hot' });
    fg.access({ step: 2, pageId: 10, label: 'M10', channel: 'fd', lruType: 'file', tag: 'hot' });
    // Even though last channel was 'fd', SimulatedPageTable still maps M10 with young PTE A=1
    expect(fg.getPageTableStats().mappedPtes).toBe(1);
    expect(fg.getPageTableStats().youngPtes).toBe(1);

    // Fill cache with 3 cold pages, then 1 more cold miss -> evict_folios() scans min_seq tail (M10)!
    // M10 has refs=1 + mapped PTE A=1 -> rmap rescues M10 (nextRefs=2 -> activate to max_seq, refs capped at 2, NOT 3!)
    fg.access({ step: 3, pageId: 11, label: 'C11', channel: 'fd', lruType: 'file', tag: 'cold' });
    fg.access({ step: 4, pageId: 12, label: 'C12', channel: 'fd', lruType: 'file', tag: 'cold' });
    fg.access({ step: 5, pageId: 13, label: 'C13', channel: 'fd', lruType: 'file', tag: 'cold' });
    const ev = fg.access({ step: 6, pageId: 14, label: 'C14', channel: 'fd', lruType: 'file', tag: 'cold' });
    expect(fg.getMetrics().rmapWalks).toBe(1);
    expect(ev.evictedPageId).toBe(11); // M10 rescued via rmap, C11 evicted instead!

    const rescued = fg
      .getVisualSnapshot()
      .fileGenerations.flatMap((g) => g.folios)
      .find((f) => f.pageId === 10)!;
    expect(rescued.refs).toBe(2);
    expect(rescued.activeMetric).toBe(false);
    expect(rescued.pteAccessed).toBe(false);

    // Age M10 back down to min_seq (3 aging cycles with A=0) so M10 sits in min_seq with refs=2,
    // then set PTE A=1 and force eviction: nextRefs=3 MUST be capped to LRU_REFS_WORKINGSET (2)!
    fg.triggerAging(7, 'age1');
    fg.triggerAging(8, 'age2');
    fg.triggerAging(9, 'age3');
    fg.access({ step: 10, pageId: 10, label: 'M10', channel: 'mapped', lruType: 'file', tag: 'hot' });
    fg.access({ step: 11, pageId: 15, label: 'C15', channel: 'fd', lruType: 'file', tag: 'cold' });
    const rescuedAgain = fg
      .getVisualSnapshot()
      .fileGenerations.flatMap((g) => g.folios)
      .find((f) => f.pageId === 10)!;
    expect(rescuedAgain.refs).toBe(2); // 2 + 1 = 3 -> capped to LRU_REFS_WORKINGSET (2) per mm/vmscan.c:5349
    expect(rescuedAgain.activeMetric).toBe(false);

    // 2. Benchmark runner steady-state ramp subtraction must apply consistently to costScores & lockAcquires
    const [row] = runHeadToHeadBenchmark(['zipf_fio'], 64, 1000, true, 100);
    for (const id of ALL_ALGO_IDS) {
      expect(row.costPerOp[id]).toBeCloseTo(row.costScores[id] / 1000, 6);
    }

    // 3. MGLRU-FG & Mainline MGLRU treat swappiness=200 (MAX_SWAPPINESS) as anon-preferred,
    //    NOT anon-only (SWAPPINESS_ANON_ONLY=201): file-only workloads still reclaim & age normally!
    for (const algo of [
      new MglruFgAlgorithm(16, { swappiness: 200 }),
      new MglruBaseAlgorithm(16, { swappiness: 200 }),
    ]) {
      for (let s = 1; s <= 64; s++) {
        algo.access({ step: s, pageId: s, label: `F${s}`, channel: 'fd', lruType: 'file', tag: 'cold' });
      }
      expect(algo.getMetrics().fileEvictions).toBe(48);
      expect(algo.getMetrics().fileResident).toBe(16);
    }
  });

  it('implements improved MGLRU-FG-RD 2-tier cold-tail activation, stalled-refault aging, and scan protection', () => {
    // 1. Eviction-only clock: lruvec->evictions stays 0 during hits/promotions, increments strictly on evictions
    const rd = new MglruFgRdAlgorithm(16, { enableShadowRefault: true, swappiness: 0 });
    for (let p = 1; p <= 16; p++) {
      rd.access({ step: p, pageId: p, label: `P${p}`, channel: 'fd', lruType: 'file', tag: 'warm' });
    }
    // Hit page 1 several times (causes promotions, ZERO evictions!)
    for (let k = 0; k < 5; k++) {
      rd.access({ step: 17 + k, pageId: 1, label: 'P1', channel: 'fd', lruType: 'file', tag: 'hot' });
    }
    expect(rd.getVisualSnapshot().rd.evictions).toBe(0);

    // Evict page 2 by reading a new page 17 -> evictions becomes 1, shadow packed with eviction=0
    const ev1 = rd.access({ step: 22, pageId: 17, label: 'P17', channel: 'fd', lruType: 'file', tag: 'cold' });
    expect(ev1.evictedPageId).toBe(2);
    expect(rd.getVisualSnapshot().rd.evictions).toBe(1);

    // Inner cold-tail FD refault (distance=2 < tail/2 ≈ 7): MUST activate straight into young half!
    const refEv = rd.access({ step: 23, pageId: 2, label: 'P2', channel: 'fd', lruType: 'file', tag: 'warm' });
    expect(refEv.outcome).toBe('refault');
    const snapAfterAct = rd.getVisualSnapshot();
    expect(snapAfterAct.rd.rdActivations).toBe(1);
    expect(snapAfterAct.rd.lastRefaultActivated).toBe(true);
    const p2 = snapAfterAct.fileGenerations.flatMap((g) => g.folios).find((f) => f.pageId === 2)!;
    expect(p2.flagAge).toBeGreaterThanOrEqual(2); // activated out of cold tail into young half!

    // 2. Outer cold-tail gentle restore: evict page 3 (refs=1), advance distance into [tail/2, tail),
    //    then refault page 3 via FD -> MUST gently restore refs (no leapfrog to young half; climbs 1 gen to flagAge=1)!
    const rd2 = new MglruFgRdAlgorithm(20, { enableShadowRefault: true, swappiness: 0 });
    let t = 1;
    for (let p = 1; p <= 20; p++) {
      rd2.access({ step: t++, pageId: p, label: `P${p}`, channel: 'fd', lruType: 'file', tag: 'warm' });
    }
    // Evict 12 pages (P1..P12) via cold misses -> P1 has eviction=0, now evictions=12, tail=20 (tail/2=10 <= d=12 < 20)
    for (let c = 1; c <= 12; c++) {
      rd2.access({ step: t++, pageId: 100 + c, label: `C${c}`, channel: 'fd', lruType: 'file', tag: 'cold' });
    }
    // Refault P1 (evicted with refs=1 at eviction=0, now distance=13 in [10, 20)!)
    const outerRef = rd2.access({ step: t++, pageId: 1, label: 'P1', channel: 'fd', lruType: 'file', tag: 'warm' });
    expect(outerRef.outcome).toBe('refault');
    const snapOuter = rd2.getVisualSnapshot();
    expect(snapOuter.rd.rdGentleRestores).toBe(1);
    expect(snapOuter.rd.rdActivations).toBe(0);
    expect(snapOuter.rd.lastRefaultRestored).toBe(true);
    const p1 = snapOuter.fileGenerations.flatMap((g) => g.folios).find((f) => f.pageId === 1)!;
    expect(p1.flagAge).toBe(1); // climbed gently to min_seq + 1 instead of leapfrogging to max_seq - 1!

    // 3. Stale shadow rejection: evict page 3, rotate hist, stream > RAM cold pages -> shadow MUST be dropped!
    let s = 24;
    rd.access({ step: s++, pageId: 199, label: 'C0', channel: 'fd', lruType: 'file', tag: 'scan' }); // evicts page 3
    rd.triggerAging(s++, 'rotate-hist');
    for (let i = 0; i < 20; i++) {
      rd.access({ step: s++, pageId: 200 + i, label: `C${i + 1}`, channel: 'fd', lruType: 'file', tag: 'scan' });
    }
    rd.triggerAging(s++, 'rotate-hist-2');
    const staleBefore = rd.getVisualSnapshot().rd.rdStaleRejected;
    const actBefore = rd.getVisualSnapshot().rd.rdActivations;
    rd.access({ step: s++, pageId: 3, label: 'P3', channel: 'fd', lruType: 'file', tag: 'cold' });
    expect(rd.getVisualSnapshot().rd.rdStaleRejected).toBeGreaterThan(staleBefore);
    expect(rd.getVisualSnapshot().rd.rdActivations).toBe(actBefore);

    // 4. Stalled-refault aging breaks 64M -> 72M cold-tail contraction stall (`stall_lru_shift` @ 128p)
    const stallRd = new MglruFgRdAlgorithm(128, { enableShadowRefault: true, swappiness: 100 });
    const stallStream = new WorkloadStream({ workloadId: 'stall_lru_shift', capacity: 128, seed: 42 });
    for (let i = 0; i < 4000; i++) {
      stallRd.access(stallStream.next());
    }
    expect(stallRd.getVisualSnapshot().rd.rdThrashAges).toBeGreaterThan(0);
    expect(stallRd.getMetrics().hitRate).toBeGreaterThan(0.84);

    // 5. Andrew Morton's 4M hot + 512M repeating scan in 128M cgroup: retains 100% of hot file across all cycles!
    const scanRd = new MglruFgRdAlgorithm(128, { enableShadowRefault: true, swappiness: 100 });
    let scStep = 1;
    for (let cycle = 0; cycle < 4; cycle++) {
      // Touch 4 hot pages 3x in shuffled order
      for (let round = 0; round < 3; round++) {
        for (const h of [4, 2, 1, 3]) {
          scanRd.access({ step: scStep++, pageId: h, label: `H${h}`, channel: 'fd', lruType: 'file', tag: 'hot' });
        }
      }
      // Stream 512 sequential scan pages (4x RAM)
      for (let p = 1000; p < 1512; p++) {
        scanRd.access({
          step: scStep++,
          pageId: p,
          label: `S${p}`,
          channel: 'fd',
          lruType: 'file',
          tag: 'scan',
          readahead: true,
        });
      }
      // All 4 hot pages MUST still be resident after every 512M repeating scan!
      const residentIds = new Set(
        scanRd.getVisualSnapshot().fileGenerations.flatMap((g) => g.folios).map((f) => f.pageId)
      );
      for (const h of [1, 2, 3, 4]) {
        expect(residentIds.has(h)).toBe(true);
      }
    }

    // 6. On cyclic_loop (C+4 over FD read()), MGLRU-FGRD cold-tail activation rescues immediately (~85%),
    //    beating MGLRU-FG (PID-assisted ~55% with MIN_LRU_BATCH=16) while Mainline MGLRU / CLRU / Plain LRU collapse to 0%
    const [cycRow] = runHeadToHeadBenchmark(['cyclic_loop'], 128, 3200, true, 100);
    expect(cycRow.hitRates.mglru_fg_rd).toBeGreaterThan(0.8);
    expect(cycRow.hitRates.mglru_fg_rd).toBeGreaterThan(cycRow.hitRates.mglru_fg + 0.2);
    expect(cycRow.hitRates.mglru_base).toBeLessThan(0.02);
    expect(cycRow.hitRates.clru).toBeLessThan(0.02);
    expect(cycRow.hitRates.plain_lru).toBeLessThan(0.02);
  });

  it('exercises multi-epoch working-set shifts on zipf_stall default workload and exposes LFU/Mainline weaknesses', () => {
    const stream = new WorkloadStream({ workloadId: 'zipf_stall', capacity: 64, zipfTheta: 1.1 });
    const seenPhases = new Set<string>();
    const seenTags = new Set<string>();
    for (let i = 0; i < 2400; i++) {
      const req = stream.next();
      if (req.phaseLabel) seenPhases.add(req.phaseLabel);
      seenTags.add(req.tag);
    }
    expect([...seenPhases].some((p) => p.includes('Epoch #1'))).toBe(true);
    expect([...seenPhases].some((p) => p.includes('WS Shift'))).toBe(true);
    expect(seenTags.has('hot')).toBe(true);
    expect(seenTags.has('phase_a')).toBe(true);
    expect(seenTags.has('phase_b')).toBe(true);

    // At 128p over 4000 ops (past working-set shifts), MGLRU-FGRD outperforms Mainline MGLRU, LFU, SIEVE, and Plain LRU
    const [row] = runHeadToHeadBenchmark(['zipf_stall'], 128, 4000, true, 100);
    expect(row.hitRates.mglru_fg_rd).toBeGreaterThan(row.hitRates.mglru_base + 0.015);
    expect(row.hitRates.mglru_fg_rd).toBeGreaterThan(row.hitRates.lfu + 0.04);
    expect(row.hitRates.mglru_fg_rd).toBeGreaterThan(row.hitRates.sieve + 0.03);
    expect(row.hitRates.mglru_fg_rd).toBeGreaterThan(row.hitRates.plain_lru);
    expect(row.costPerOp.mglru_fg_rd).toBeLessThan(row.costPerOp.clru);
  });

  it('tracks fixed physical RAM PFN layout in LinuxMMModel and reuses evicted PFNs in place', () => {
    const rd = new MglruFgRdAlgorithm(4, { enableShadowRefault: true, swappiness: 100 });
    expect(rd.getPhysicalFrames()).toEqual([null, null, null, null]);

    // Cold fills PFN 0, 1, 2, 3 in order
    for (let p = 1; p <= 4; p++) {
      rd.access({ step: p, pageId: p, label: `P${p}`, channel: 'fd', lruType: 'file', tag: 'warm' });
    }
    const afterFill = rd.getPhysicalFrames();
    expect(afterFill.map((f) => f?.pageId)).toEqual([1, 2, 3, 4]);
    expect(afterFill.map((f) => f?.pfn)).toEqual([0, 1, 2, 3]);

    // Hitting P1 promotes it logically across LRU gens, yet its physical PFN MUST remain 0
    rd.access({ step: 5, pageId: 1, label: 'P1', channel: 'fd', lruType: 'file', tag: 'hot' });
    rd.access({ step: 6, pageId: 1, label: 'P1', channel: 'fd', lruType: 'file', tag: 'hot' });
    const afterHit = rd.getPhysicalFrames();
    expect(afterHit[0]?.pageId).toBe(1);
    expect(afterHit[0]?.lastTouchStep).toBe(6);
    expect(afterHit[0]?.lastOutcome).toBe('hit_promote');

    // Evicting P2 (at PFN 1) allocates P5 directly into PFN 1 with replacedLabel='P2', leaving P1/P3/P4 untouched
    const ev = rd.access({ step: 7, pageId: 5, label: 'P5', channel: 'fd', lruType: 'file', tag: 'cold' });
    expect(ev.evictedPageId).toBe(2);
    const afterEvict = rd.getPhysicalFrames();
    expect(afterEvict[0]?.pageId).toBe(1);
    expect(afterEvict[1]?.pageId).toBe(5);
    expect(afterEvict[1]?.pfn).toBe(1);
    expect(afterEvict[1]?.replacedLabel).toBe('P2');
    expect(afterEvict[1]?.lastOutcome).toBe('miss');
    expect(afterEvict[2]?.pageId).toBe(3);
    expect(afterEvict[3]?.pageId).toBe(4);
  });

  it('exercises Ideal Cold Cache Pollution and Hot Cache Pollution dual failure modes', () => {
    const [coldRow, hotRow] = runHeadToHeadBenchmark(
      ['cold_pollution', 'hot_pollution'],
      128,
      4000,
      true,
      100
    );

    // Cold Cache Pollution (1-shot scan): Plain LRU gets wiped (<40%), while scan-resistant MGLRU-FGRD & MGLRU-FG retain ~97% hot set
    expect(coldRow.hitRates.plain_lru).toBeLessThan(0.4);
    expect(coldRow.hitRates.mglru_fg_rd).toBeGreaterThan(0.52);
    expect(coldRow.hitRates.mglru_fg).toBeGreaterThan(0.52);
    expect(coldRow.costPerOp.mglru_fg_rd).toBeLessThanOrEqual(coldRow.costPerOp.mglru_fg);

    // Hot Cache Pollution: Mainline MGLRU (sticky PG_workingset Tier 3 force-protection!), LFU & SIEVE choke (<25%),
    // while MGLRU-FGRD, MGLRU-FG, CLRU, ARC, and Plain LRU age out dead hot sets and recover cleanly
    expect(hotRow.hitRates.mglru_base).toBeLessThan(0.25);
    expect(hotRow.hitRates.lfu).toBeLessThan(0.25);
    expect(hotRow.hitRates.sieve).toBeLessThan(0.25);
    expect(hotRow.hitRates.plain_lru).toBeGreaterThan(0.85);
    expect(hotRow.hitRates.mglru_fg_rd).toBeGreaterThan(0.6);
    expect(hotRow.hitRates.mglru_fg).toBeGreaterThan(0.75);
    expect(hotRow.hitRates.mglru_fg).toBeGreaterThan(hotRow.hitRates.mglru_base + 0.45);
    expect(hotRow.hitRates.mglru_fg_rd).toBeGreaterThan(hotRow.hitRates.mglru_base + 0.4);

    // Every workload declares a non-empty exact pattern string
    for (const wl of WORKLOAD_LIST) {
      expect(wl.pattern.length).toBeGreaterThan(10);
    }
  });

  it('matches Linux kernel fidelity invariants: stale anon swapcache placement, CLRU pgrotate, and zero spurious afterEvict aging', () => {
    // 1. Swapped-in anon folio with a STALE shadow still carries PG_swapcache=1 (`lru_gen_folio_seq` -> min_seq, not max_seq-1)
    for (const algo of [
      new MglruBaseAlgorithm(8, { enableShadowRefault: true, swappiness: 100 }),
      new MglruFgAlgorithm(8, { enableShadowRefault: true, swappiness: 100 }),
      new MglruFgRdAlgorithm(8, { enableShadowRefault: true, swappiness: 100 }),
    ]) {
      let s = 1;
      for (let i = 1; i <= 8; i++) {
        algo.access({ step: s++, pageId: i, label: `A${i}`, channel: 'mapped', lruType: 'anon', tag: 'warm' });
      }
      // Force 4 aging cycles + evict A1 so A1's shadow becomes non-recent/stale
      for (let k = 0; k < 4; k++) algo.triggerAging(s++, `age-${k}`);
      for (let i = 100; i < 124; i++) {
        algo.access({ step: s++, pageId: i, label: `C${i}`, channel: 'fd', lruType: 'file', readahead: true, tag: 'scan' });
      }
      for (let k = 0; k < 4; k++) algo.triggerAging(s++, `stale-${k}`);
      // Swap A1 back in: shadow is stale (`isRefault=false`), yet `isSwapcache=true` -> enters min_seq (NOT max_seq - 1)!
      const ev = algo.access({ step: s++, pageId: 1, label: 'A1', channel: 'mapped', lruType: 'anon', tag: 'warm' });
      expect(ev.outcome).toBe('miss');
      const snap = algo.getVisualSnapshot();
      const a1 = snap.anonGenerations.flatMap((g) => g.folios).find((f) => f.pageId === 1)!;
      expect(a1).toBeDefined();
      expect(a1.flagAge).toBe(0); // oldest gen (`min_seq`), NOT `max_seq - 1`!
    }

    // 2. Pure cold scan stream on MGLRU-FG / MGLRU-Base / MGLRU-FGRD performs ZERO spurious aging cycles at DEF_PRIORITY
    for (const algo of [
      new MglruBaseAlgorithm(32, { enableShadowRefault: true, swappiness: 100 }),
      new MglruFgAlgorithm(32, { enableShadowRefault: true, swappiness: 100 }),
      new MglruFgRdAlgorithm(32, { enableShadowRefault: true, swappiness: 100 }),
    ]) {
      for (let i = 1; i <= 256; i++) {
        algo.access({ step: i, pageId: i, label: `S${i}`, channel: 'fd', lruType: 'file', readahead: true, tag: 'scan' });
      }
      expect(algo.getMetrics().agingCycles).toBe(0);
    }

    // 3. CLRU records PGROTATE on shrink_inactive_list() mapped rotations and ages nonresident on active exec rotation
    const clru = new ClruAlgorithm(4, { enableShadowRefault: true, swappiness: 100 });
    for (let i = 1; i <= 4; i++) {
      clru.access({ step: i, pageId: i, label: `M${i}`, channel: 'mapped', lruType: 'file', tag: 'warm' });
    }
    // Miss M5 -> shrink_inactive_list checks M1..M4 (all pteYoung=true -> FOLIOREF_KEEP rotations) then evicts M1 on 2nd pass
    const evClru = clru.access({ step: 5, pageId: 5, label: 'M5', channel: 'mapped', lruType: 'file', tag: 'warm' });
    expect(evClru.evictedPageId).toBe(1);
    expect(clru.getVisualSnapshot().shrinkInactiveRmapWalks).toBeGreaterThanOrEqual(5);
  });

  it('aligns no-folio_batch ref-before-add, inc_min_seq non-evictable O(1) wrap, and last-gen RMAP second chance', () => {
    // 1. No folio_batch: sync FD refault with refs=1 sets refs=2 BEFORE lru_gen_add_folio() -> lands physically in min_seq+1 (no lazy mismatch!)
    const fg = new MglruFgAlgorithm(64, { enableShadowRefault: true, swappiness: 0 });
    let s = 1;
    for (let i = 1; i <= 64; i++) {
      fg.access({ step: s++, pageId: i, label: `F${i}`, channel: 'fd', lruType: 'file', readahead: false, tag: 'warm' });
    }
    // Evict F1 (refs=1 -> shadow.refs=1), then refault F1 via sync FD read()
    const ev1 = fg.access({ step: s++, pageId: 65, label: 'F65', channel: 'fd', lruType: 'file', readahead: false, tag: 'cold' });
    expect(ev1.evictedPageId).toBe(1);
    const ref1 = fg.access({ step: s++, pageId: 1, label: 'F1', channel: 'fd', lruType: 'file', readahead: false, tag: 'warm' });
    expect(ref1.outcome).toBe('refault');
    const f1 = fg.getVisualSnapshot().fileGenerations.flatMap((g) => g.folios).find((x) => x.pageId === 1)!;
    expect(f1.refs).toBe(2);
    expect(f1.flagAge).toBe(1);
    expect(f1.listAge).toBe(1);
    expect(f1.lazyPromoted).toBe(false);

    // 2. Mainline MGLRU: sync FD enters max_seq-2 (flagAge=1), whereas readahead enters min_seq (flagAge=0) and does NOT move when consumed
    const base = new MglruBaseAlgorithm(64, { enableShadowRefault: true, swappiness: 0 });
    base.access({ step: 1, pageId: 1, label: 'SYNC', channel: 'fd', lruType: 'file', readahead: false, tag: 'warm' });
    base.access({ step: 2, pageId: 2, label: 'RA', channel: 'fd', lruType: 'file', readahead: true, tag: 'warm' });
    const baseFolios = base.getVisualSnapshot().fileGenerations.flatMap((g) => g.folios);
    const syncFolio = baseFolios.find((x) => x.pageId === 1)!;
    const raFolio = baseFolios.find((x) => x.pageId === 2)!;
    expect(syncFolio.flagAge).toBe(1);
    expect(raFolio.flagAge).toBe(0);
    expect(raFolio.refs).toBe(1);

    // 3. inc_min_seq() skips walking non-evictable ANON when swappiness=0 (O(1) ring wrap, zero PGSCAN cost!)
    const fgNoSwap = new MglruFgAlgorithm(64, { enableShadowRefault: true, swappiness: 0 });
    for (let a = 1; a <= 8; a++) {
      fgNoSwap.access({ step: a, pageId: 1000 + a, label: `A${a}`, channel: 'mapped', lruType: 'anon', tag: 'warm' });
    }
    // Age twice so anon folios sit in min_seq (nr_gens=4), then trigger aging once more
    fgNoSwap.triggerAging(9, 'age-1');
    fgNoSwap.triggerAging(10, 'age-2');
    const scannedBefore = fgNoSwap.getMetrics().scanned;
    fgNoSwap.triggerAging(11, 'age-3');
    expect(fgNoSwap.getMetrics().scanned).toBe(scannedBefore);
    expect(fgNoSwap.getMetrics().anonResident).toBe(8);

    // 4. evict_folios() still runs folio_referenced() on the last gen (minGen === maxGen), rescuing young mapped folio
    const lv = createFgLruvec();
    lv.min_seq[LRU_GEN_FILE] = lv.max_seq; // min_seq === max_seq (only the newest gen exists!)
    const maxGen = lru_gen_from_seq(lv.max_seq);
    const maxListId = FG_GEN_LIST[LRU_GEN_FILE][maxGen];
    const lastGenModel = new LinuxMMModel<FgPolicyState>(
      {
        id: 'mglru_fg',
        supportsWalkMm: true,
        usesShadowXarray: false,
        reset(mm) {
          mm.createList(maxListId);
        },
        describePteHit: () => '',
        folioMarkAccessed: () => ({ outcome: 'hit', detail: '' }),
        shrinkLruvec(mm) {
          return evict_folios(lv, LRU_GEN_FILE, 6, 0, mm).victim;
        },
        folioAddLru(folio, _shadow, mm) {
          const lruState: FgPolicyState = {
            type: LRU_GEN_FILE,
            listGen: maxGen,
            flagGen: maxGen,
            refs: 0,
            activeHint: false,
          };
          folio.lruState = lruState;
          lv.nr_pages[LRU_GEN_FILE][maxGen]++;
          mm.listAdd(maxListId, folio);
          return { lruState, isRefault: false };
        },
        getActiveInactiveCounts: () => ({ active: 0, inactive: 0 }),
        getVisualSnapshot: () => ({ kind: 'plain_lru', evictEnd: 'tail', entries: [] }),
      },
      2,
      { enableShadowRefault: false, swappiness: 0 }
    );
    // Insert M1 (mapped, pteYoung=true -> tail of max_seq) then F2 (unmapped -> head of max_seq)
    lastGenModel.access({ step: 1, pageId: 1, label: 'M1', channel: 'mapped', lruType: 'file', tag: 'hot' });
    lastGenModel.access({ step: 2, pageId: 2, label: 'F2', channel: 'fd', lruType: 'file', tag: 'cold' });
    // Eviction on max_seq (minGen === maxGen) MUST check M1 via rmap, clear pteYoung, rotate M1 to head, and evict F2!
    const evLast = lastGenModel.access({ step: 3, pageId: 3, label: 'F3', channel: 'fd', lruType: 'file', tag: 'cold' });
    expect(evLast.evictedPageId).toBe(2);
    expect(lastGenModel.getMetrics().rmapWalks).toBe(1);
    expect(lastGenModel.getPageTableStats().youngPtes).toBe(0);
  });

  it('covers MGLRU-FG generation-wrap failure rescued by MGLRU-FGRD on dedicated Repeating 4x Scan', () => {
    // 1. Dedicated `repeating_scan` benchmark across RAM=64p and 128p: MGLRU-FG falsely promotes wrapping 4x cold scan (<40%),
    //    while MGLRU-FGRD rejects stale shadows (`d > total`) and stays cleanly >40%
    for (const cap of [64, 128]) {
      const [repRow] = runHeadToHeadBenchmark(['repeating_scan'], cap, 4000, true, 100);
      expect(repRow.hitRates.mglru_fg_rd).toBeGreaterThan(0.41);
      expect(repRow.hitRates.mglru_fg).toBeLessThan(0.4);
      expect(repRow.hitRates.mglru_fg_rd).toBeGreaterThan(repRow.hitRates.mglru_fg + 0.04);
      expect(repRow.hitRates.plain_lru).toBeLessThan(0.25);
    }

    // 2. AKPM repeating 4x RAM scan + hot mmap: MGLRU-FGRD retains 100% of hot pages, while MGLRU-FG loses >50% on scan wrap
    const scanFg = new MglruFgAlgorithm(128, { enableShadowRefault: true, swappiness: 100 });
    const scanRd = new MglruFgRdAlgorithm(128, { enableShadowRefault: true, swappiness: 100 });
    let step = 1;
    let fgHotHits = 0;
    let rdHotHits = 0;
    let hotOps = 0;
    const hotCount = 44;
    for (let cyc = 0; cyc < 6; cyc++) {
      for (let h = 1; h <= hotCount; h++) {
        const req = { step: step++, pageId: h, label: `H${h}`, channel: 'mapped' as const, lruType: 'file' as const, tag: 'hot' as const };
        const evFg = scanFg.access(req);
        const evRd = scanRd.access(req);
        if (cyc > 0) {
          hotOps++;
          if (evFg.outcome !== 'miss' && evFg.outcome !== 'refault') fgHotHits++;
          if (evRd.outcome !== 'miss' && evRd.outcome !== 'refault') rdHotHits++;
        }
      }
      for (let p = 0; p < 512; p++) {
        const req = { step: step++, pageId: 2000 + p, label: `S${p}`, channel: 'fd' as const, lruType: 'file' as const, readahead: true, tag: 'scan' as const };
        scanFg.access(req);
        scanRd.access(req);
      }
    }
    expect(rdHotHits).toBe(hotOps); // 100% hot retention across all 5 post-warmup 4x scans!
    expect(fgHotHits).toBeLessThan(hotOps * 0.5); // MGLRU-FG loses >50% of hot touches due to false-recent scan wrap!
  });
});
