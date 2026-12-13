import { useEffect, useRef } from 'react';
import * as d3 from 'd3';
import type { MglruFolioSnapshot, MglruSnapshot } from '../engine/types';
import { TIER_STYLES } from './FolioTile';

interface LogicalHotnessChartProps {
  activeSnap: MglruSnapshot;
  mode: 'fg_rd' | 'fg' | 'base';
  selectedFolioId: number | null;
  onSelectFolio: (folio: MglruFolioSnapshot) => void;
}

export function LogicalHotnessChart({
  activeSnap,
  mode,
  selectedFolioId,
  onSelectFolio,
}: LogicalHotnessChartProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const snap = activeSnap;
  const isFg = mode !== 'base';

  useEffect(() => {
    const svgEl = svgRef.current;
    if (!svgEl) return;

    const width = 560;
    const height = 345;
    const margin = { top: 38, right: 24, bottom: 44, left: 50 };
    const innerW = width - margin.left - margin.right;
    const innerH = height - margin.top - margin.bottom;

    const svg = d3.select(svgEl);
    svg.selectAll('*').remove();

    const defs = svg.append('defs');
    const addMarker = (id: string, color: string) => {
      defs
        .append('marker')
        .attr('id', id)
        .attr('viewBox', '0 0 10 10')
        .attr('refX', 8)
        .attr('refY', 5)
        .attr('markerWidth', 5.5)
        .attr('markerHeight', 5.5)
        .attr('orient', 'auto')
        .append('path')
        .attr('d', 'M 0 1.5 L 8.5 5 L 0 8.5 z')
        .attr('fill', color);
    };
    addMarker('arrow-green', '#4ade80');
    addMarker('arrow-amber', '#f59e0b');
    addMarker('arrow-red', '#ef4444');

    const g = svg
      .append('g')
      .attr('transform', `translate(${margin.left},${margin.top})`);

    const maxRefs = isFg ? 7 : 4;
    const xScale = d3.scaleLinear().domain([-0.5, 3.5]).range([0, innerW]);
    const yScale = d3.scaleLinear().domain([-0.4, maxRefs + 0.65]).range([innerH, 0]);

    // Expiring zone hatch backdrop
    g.append('rect')
      .attr('x', xScale(-0.5))
      .attr('y', 0)
      .attr('width', xScale(1.5) - xScale(-0.5))
      .attr('height', innerH)
      .attr('fill', 'rgba(239, 68, 68, 0.045)')
      .attr('stroke', 'rgba(239, 68, 68, 0.2)')
      .attr('stroke-dasharray', '3,3');

    g.append('text')
      .attr('x', xScale(0.5))
      .attr('y', 12)
      .attr('text-anchor', 'middle')
      .attr('fill', 'rgba(248, 113, 113, 0.8)')
      .attr('font-family', 'IBM Plex Mono, monospace')
      .attr('font-size', 8.5)
      .text('EXPIRING GENS (min_seq, min+1)');

    if (!isFg) {
      g.append('rect')
        .attr('x', xScale(1.5))
        .attr('y', 0)
        .attr('width', xScale(3.5) - xScale(1.5))
        .attr('height', innerH)
        .attr('fill', 'rgba(56, 189, 248, 0.04)')
        .attr('stroke', 'rgba(56, 189, 248, 0.2)')
        .attr('stroke-dasharray', '3,3');

      g.append('text')
        .attr('x', xScale(2.5))
        .attr('y', 12)
        .attr('text-anchor', 'middle')
        .attr('fill', 'rgba(56, 189, 248, 0.8)')
        .attr('font-family', 'IBM Plex Mono, monospace')
        .attr('font-size', 8.5)
        .text('GEN-WINDOW ACTIVE (jumpy)');
    }

    // Crisp outer frame (oscilloscope graticule)
    g.append('rect')
      .attr('width', innerW)
      .attr('height', innerH)
      .attr('fill', 'none')
      .attr('stroke', '#252a32');

    // Vertical column axes
    for (let col = 0; col < 4; col++) {
      g.append('line')
        .attr('x1', xScale(col))
        .attr('x2', xScale(col))
        .attr('y1', 0)
        .attr('y2', innerH)
        .attr('stroke', '#181c22')
        .attr('stroke-width', 1);
    }

    // Horizontal refs grid + kernel thresholds
    for (let r = 0; r <= maxRefs; r++) {
      const y = yScale(r);
      const isThreshold = isFg && (r === 2 || r === 3 || r === 7);
      g.append('line')
        .attr('x1', 0)
        .attr('x2', innerW)
        .attr('y1', y)
        .attr('y2', y)
        .attr(
          'stroke',
          isFg && r === 7
            ? 'rgba(239, 68, 68, 0.45)'
            : isFg && r === 3
              ? 'rgba(249, 115, 22, 0.45)'
              : isFg && r === 2
                ? 'rgba(245, 158, 11, 0.4)'
                : '#15181d'
        )
        .attr('stroke-dasharray', isThreshold ? '4,3' : null);

      g.append('text')
        .attr('x', -9)
        .attr('y', y + 3)
        .attr('text-anchor', 'end')
        .attr('fill', isThreshold ? '#d4d4cc' : '#636a74')
        .attr('font-family', 'IBM Plex Mono, monospace')
        .attr('font-size', 9.5)
        .text(String(r));
    }

    if (isFg) {
      const labels: Array<[number, string, string, number]> = [
        [2, 'LRU_REFS_WORKINGSET (T1)', '#f59e0b', -5],
        [3, 'LRU_REFS_PROTECTED / ACT', '#f97316', -5],
        [7, 'LRU_REFS_MAX -> OVERFLOW', '#ef4444', -13],
      ];
      for (const [r, txt, col, yOff] of labels) {
        g.append('text')
          .attr('x', innerW - 4)
          .attr('y', yScale(r) + yOff)
          .attr('text-anchor', 'end')
          .attr('fill', col)
          .attr('font-family', 'IBM Plex Mono, monospace')
          .attr('font-size', 8)
          .text(txt);
      }

      // Expiring-gen promotion curve
      g.append('path')
        .attr(
          'd',
          `M ${xScale(0.12)} ${yScale(2)} Q ${xScale(0.55)} ${yScale(2.75)} ${xScale(0.88)} ${yScale(2.25)}`
        )
        .attr('fill', 'none')
        .attr('stroke', 'rgba(245, 158, 11, 0.6)')
        .attr('stroke-width', 1.3)
        .attr('stroke-dasharray', '3,2')
        .attr('marker-end', 'url(#arrow-amber)');

      // Frequency overflow curve (refs 7 -> 3, gen+1)
      g.append('path')
        .attr(
          'd',
          `M ${xScale(2.12)} ${yScale(7)} C ${xScale(2.55)} ${yScale(7.1)} ${xScale(2.6)} ${yScale(3.6)} ${xScale(2.86)} ${yScale(3.15)}`
        )
        .attr('fill', 'none')
        .attr('stroke', 'rgba(239, 68, 68, 0.7)')
        .attr('stroke-width', 1.4)
        .attr('stroke-dasharray', '4,2')
        .attr('marker-end', 'url(#arrow-red)');
    }

    // Top O(1) aging direction vector
    svg
      .append('line')
      .attr('x1', margin.left + xScale(3.1))
      .attr('x2', margin.left + xScale(0.25))
      .attr('y1', 16)
      .attr('y2', 16)
      .attr('stroke', '#4ade80')
      .attr('stroke-width', 1.3)
      .attr('stroke-dasharray', '4,3')
      .attr('marker-end', 'url(#arrow-green)');

    svg
      .append('text')
      .attr('x', margin.left + xScale(1.7))
      .attr('y', 11)
      .attr('text-anchor', 'middle')
      .attr('fill', '#4ade80')
      .attr('font-family', 'IBM Plex Mono, monospace')
      .attr('font-size', 9)
      .text('O(1) AGING: inc_max_seq() shifts logical hotness left');

    const colTitles = ['min_seq (evict)', 'min+1 (exp)', 'max-1 (warm)', 'max_seq (new)'];
    for (let col = 0; col < 4; col++) {
      g.append('text')
        .attr('x', xScale(col))
        .attr('y', innerH + 17)
        .attr('text-anchor', 'middle')
        .attr('fill', col === 0 ? '#fca5a5' : col === 3 ? '#86efac' : '#8c929b')
        .attr('font-family', 'IBM Plex Mono, monospace')
        .attr('font-size', 9)
        .text(colTitles[col]);
    }

    svg
      .append('text')
      .attr('transform', `translate(14, ${margin.top + innerH / 2}) rotate(-90)`)
      .attr('text-anchor', 'middle')
      .attr('fill', '#7a818c')
      .attr('font-family', 'IBM Plex Mono, monospace')
      .attr('font-size', 9.5)
      .text(isFg ? 'folio_lru_refs() [0..7]' : 'folio_lru_refs() [0..4]');

    const allFolios = snap.generations.flatMap((gen) => gen.folios);
    const dense = allFolios.length > 40;
    const cellGroups = new Map<string, MglruFolioSnapshot[]>();
    for (const f of allFolios) {
      const key = `${f.flagAge}:${f.refs}`;
      const arr = cellGroups.get(key) ?? [];
      arr.push(f);
      cellGroups.set(key, arr);
    }

    for (const [, list] of cellGroups) {
      const cols = dense ? Math.min(list.length, 10) : Math.min(list.length, 3);
      const rows = Math.ceil(list.length / cols);
      const stepX = dense ? 8.5 : 22;
      const stepY = dense ? 7.5 : 16;
      const maxCellHalfH = dense ? 13 : 999;

      list.forEach((f, idx) => {
        const colIdx = idx % cols;
        const rowIdx = Math.floor(idx / cols);
        const dx = (colIdx - (cols - 1) / 2) * stepX;
        const rawDy = (rowIdx - (rows - 1) / 2) * stepY;
        const dy = Math.max(-maxCellHalfH, Math.min(maxCellHalfH, rawDy));

        const cx = xScale(f.flagAge) + dx;
        const cy = yScale(f.refs) + dy;
        const tierHex = TIER_STYLES[Math.min(3, Math.max(0, f.tier))].hex;
        const isSelected = selectedFolioId === f.pageId;

        if (f.lazyPromoted && (!dense || isSelected || idx < 6)) {
          g.append('line')
            .attr('x1', xScale(f.listAge))
            .attr('y1', cy)
            .attr('x2', cx)
            .attr('y2', cy)
            .attr('stroke', 'rgba(74, 222, 128, 0.35)')
            .attr('stroke-width', dense ? 0.8 : 1.1)
            .attr('stroke-dasharray', '2,2');
        }

        const nodeG = g
          .append('g')
          .attr('transform', `translate(${cx}, ${cy})`)
          .style('cursor', 'pointer')
          .on('click', () => onSelectFolio(f));

        nodeG
          .append('title')
          .text(
            `${f.label} | gen g${f.flagGen} (age=${f.flagAge}) | refs=${f.refs} | logical=${f.flagAge * 5 + f.refs} | T${f.tier}${f.pteAccessed ? ' | PTE A=1' : ''}`
          );

        if (dense) {
          const s = isSelected ? 9 : 6.5;
          nodeG
            .append('rect')
            .attr('x', -s / 2)
            .attr('y', -s / 2)
            .attr('width', s)
            .attr('height', s)
            .attr('fill', f.pteAccessed ? '#4ade80' : tierHex)
            .attr('fill-opacity', isSelected ? 1 : 0.78)
            .attr('stroke', isSelected ? '#ffffff' : f.lazyPromoted ? '#4ade80' : '#08090a')
            .attr('stroke-width', isSelected ? 1.5 : f.lazyPromoted ? 1.1 : 0.6);
        } else {
          // Crisp square technical marker (not puffy bubble)
          const s = isSelected ? 19 : 16;
          nodeG
            .append('rect')
            .attr('x', -s / 2)
            .attr('y', -s / 2 + 1)
            .attr('width', s)
            .attr('height', s - 2)
            .attr('fill', '#0a0c0e')
            .attr('stroke', isSelected ? '#4ade80' : tierHex)
            .attr('stroke-width', isSelected ? 2 : f.lazyPromoted ? 1.5 : 1.1)
            .attr('stroke-dasharray', f.lazyPromoted && !isSelected ? '2,1.5' : null);

          nodeG
            .append('text')
            .attr('y', 3)
            .attr('text-anchor', 'middle')
            .attr('fill', tierHex)
            .attr('font-family', 'IBM Plex Mono, monospace')
            .attr('font-size', 7)
            .attr('font-weight', 700)
            .text(f.label.slice(0, 3));

          if (!isFg && f.workingset) {
            nodeG
              .append('rect')
              .attr('x', 5.5)
              .attr('y', -8.5)
              .attr('width', 4.5)
              .attr('height', 4.5)
              .attr('fill', '#ef4444');
          }
        }
      });

      if (dense && list.length >= 4) {
        const first = list[0];
        const tierHex = TIER_STYLES[Math.min(3, Math.max(0, first.tier))].hex;
        g.append('text')
          .attr('x', xScale(first.flagAge) + (cols * stepX) / 2 + 4)
          .attr('y', yScale(first.refs) + 3)
          .attr('fill', tierHex)
          .attr('font-family', 'IBM Plex Mono, monospace')
          .attr('font-size', 8)
          .attr('font-weight', 700)
          .text(`x${list.length}`);
      }
    }
  }, [snap, isFg, selectedFolioId, onSelectFolio]);

  return (
    <div className="k-panel flex flex-col overflow-hidden">
      <div className="k-panel-bar flex items-center justify-between px-3 py-1.5 font-mono text-[11px]">
        <span className="font-bold text-[#e2e2dc]">
          <span className="text-[#4ade80]">[2D]</span> LOGICAL HOTNESS PHASE SPACE{' '}
          <span className="font-normal text-[#7a818c]">(gen_age x refs)</span>
        </span>
        <span className="text-[10px] text-[#4ade80]">
          {mode === 'fg_rd'
            ? 'MGLRU-FGRD: 4 gens x 8 refs + RD'
            : isFg
              ? 'MGLRU-FG: 4 gens x 8 refs'
              : 'MAINLINE: FD pinned in min_seq'}
        </span>
      </div>

      <div className="flex flex-1 items-center justify-center bg-[#08090a] p-2">
        <svg
          ref={svgRef}
          viewBox="0 0 560 345"
          className="h-[345px] w-full max-w-[580px] select-none"
        />
      </div>
    </div>
  );
}
