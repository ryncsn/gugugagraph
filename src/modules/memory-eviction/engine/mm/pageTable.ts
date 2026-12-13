/**
 * Simulated 2-Level Hardware Page Table (`PMD -> PTE`), Reverse Mapping (`mm/rmap.c`),
 * PMD Lookaround (`lru_gen_look_around`), and Forward Page Table Walker (`walk_mm`).
 *
 * Layer 2 MM subsystem owned by `LinuxMMModel`. Models:
 * - Forward MMU translation (`PMD -> PTE`, `SIM_PMD_SIZE = 8`, matching `MIN_LRU_BATCH` lookaround)
 * - Hardware sticky `pte_young` (Accessed) bit — collapses repeated CPU hits into 1 boolean bit
 * - Policy-agnostic `folio_referenced()` reverse-mapping lookup (`rmap`)
 * - Optional `lru_gen_look_around()` same-PMD sibling scan under the same PTL (0 extra rmap walks)
 * - Optional forward PMD-by-PMD `walk_mm()` sweep (Bloom filter omitted)
 */

export const SIM_PMD_SIZE = 8;

export interface MappedFolioTarget {
  readonly pageId: number;
  pteYoung: boolean;
}

export interface SimulatedPte<TFolio extends MappedFolioTarget> {
  readonly pageId: number;
  readonly pmdIdx: number;
  readonly pteOffset: number;
  /** Hardware MMU Accessed bit (`pte_young`) */
  young: boolean;
  readonly folio: TFolio;
}

export interface PageTableStats {
  readonly pmdCount: number;
  readonly mappedPtes: number;
  readonly youngPtes: number;
}

export interface RmapResult {
  readonly wasMapped: boolean;
  readonly wasYoung: boolean;
  readonly lookaroundChecked: number;
  readonly lookaroundYoung: number;
}

export interface WalkMmResult {
  readonly ptesChecked: number;
  readonly youngFound: number;
}

export class SimulatedPageTable<TFolio extends MappedFolioTarget> {
  /** pmdIdx -> (pteOffset -> SimulatedPte) */
  private pmds = new Map<number, Map<number, SimulatedPte<TFolio>>>();
  private mappedPteCount = 0;

  clear(): void {
    this.pmds.clear();
    this.mappedPteCount = 0;
  }

  private splitAddress(pageId: number): { pmdIdx: number; pteOffset: number } {
    const pmdIdx = Math.floor(pageId / SIM_PMD_SIZE);
    const pteOffset = ((pageId % SIM_PMD_SIZE) + SIM_PMD_SIZE) % SIM_PMD_SIZE;
    return { pmdIdx, pteOffset };
  }

  /** Hardware MMU fault-in or TLB hit: install PTE if absent and set sticky `pte_young = true`. */
  installOrTouch(folio: TFolio): void {
    const { pmdIdx, pteOffset } = this.splitAddress(folio.pageId);
    let pmd = this.pmds.get(pmdIdx);
    if (!pmd) {
      pmd = new Map<number, SimulatedPte<TFolio>>();
      this.pmds.set(pmdIdx, pmd);
    }
    let pte = pmd.get(pteOffset);
    if (!pte) {
      pte = {
        pageId: folio.pageId,
        pmdIdx,
        pteOffset,
        young: true,
        folio,
      };
      pmd.set(pteOffset, pte);
      this.mappedPteCount++;
    } else {
      pte.young = true;
    }
    folio.pteYoung = true;
  }

  /** `folio_mapped()` — check whether a folio currently has a present PTE in the Page Table. */
  isMapped(pageId: number): boolean {
    const { pmdIdx, pteOffset } = this.splitAddress(pageId);
    return this.pmds.get(pmdIdx)?.has(pteOffset) ?? false;
  }

  /** `try_to_unmap()` — remove a folio's PTE upon eviction (pruning empty PMDs). */
  unmap(pageId: number): void {
    const { pmdIdx, pteOffset } = this.splitAddress(pageId);
    const pmd = this.pmds.get(pmdIdx);
    if (!pmd) return;
    if (pmd.delete(pteOffset)) {
      this.mappedPteCount--;
      if (pmd.size === 0) {
        this.pmds.delete(pmdIdx);
      }
    }
  }

  /**
   * `mm/rmap.c: folio_referenced()` + optional `mm/vmscan.c: lru_gen_look_around()`.
   * Pure and policy-agnostic: returns whether the folio was mapped, whether `pte_young` was set,
   * and how many same-PMD siblings were checked/promoted via lookaround.
   */
  folioReferenced(
    folio: TFolio,
    lruGenLookAround?: (neighbor: TFolio) => void
  ): RmapResult {
    const { pmdIdx, pteOffset } = this.splitAddress(folio.pageId);
    const pmd = this.pmds.get(pmdIdx);
    const pte = pmd?.get(pteOffset);
    if (!pte) {
      folio.pteYoung = false;
      return { wasMapped: false, wasYoung: false, lookaroundChecked: 0, lookaroundYoung: 0 };
    }

    const wasYoung = pte.young;
    pte.young = false;
    folio.pteYoung = false;

    let lookaroundChecked = 0;
    let lookaroundYoung = 0;

    if (wasYoung && lruGenLookAround && pmd) {
      for (const sibling of pmd.values()) {
        if (sibling.pageId === folio.pageId) continue;
        lookaroundChecked++;
        if (sibling.young) {
          sibling.young = false;
          sibling.folio.pteYoung = false;
          lookaroundYoung++;
          lruGenLookAround(sibling.folio);
        }
      }
    }

    return { wasMapped: true, wasYoung, lookaroundChecked, lookaroundYoung };
  }

  /**
   * `mm/vmscan.c: walk_mm()` — forward PMD-by-PMD sweep clearing sticky `pte_young` bits.
   */
  walkMm(visitor: (folio: TFolio) => void): WalkMmResult {
    let ptesChecked = 0;
    let youngFound = 0;
    for (const pmd of this.pmds.values()) {
      for (const pte of pmd.values()) {
        ptesChecked++;
        if (pte.young) {
          pte.young = false;
          pte.folio.pteYoung = false;
          youngFound++;
          visitor(pte.folio);
        }
      }
    }
    return { ptesChecked, youngFound };
  }

  getStats(): PageTableStats {
    let youngPtes = 0;
    for (const pmd of this.pmds.values()) {
      for (const pte of pmd.values()) {
        if (pte.young) youngPtes++;
      }
    }
    return {
      pmdCount: this.pmds.size,
      mappedPtes: this.mappedPteCount,
      youngPtes,
    };
  }
}
