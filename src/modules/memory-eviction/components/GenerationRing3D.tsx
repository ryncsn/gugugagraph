import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import type { MglruFolioSnapshot, MglruSnapshot } from '../engine/types';

interface GenerationRing3DProps {
  snapshot: MglruSnapshot;
  selectedFolioId: number | null;
  onSelectFolio: (folio: MglruFolioSnapshot) => void;
  onTriggerAging: () => void;
}

// Cohesive thermal-phosphor hardware ramp (matches FolioTile & Phase Space)
const TIER_HEX = [0x38bdf8, 0xf59e0b, 0xf97316, 0xef4444];

export function GenerationRing3D({
  snapshot,
  selectedFolioId,
  onSelectFolio,
  onTriggerAging,
}: GenerationRing3DProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [hovered, setHovered] = useState<MglruFolioSnapshot | null>(null);
  const [autoRotate, setAutoRotate] = useState(true);
  const [webglError, setWebglError] = useState(false);

  const autoRotateRef = useRef(autoRotate);
  autoRotateRef.current = autoRotate;
  const onSelectRef = useRef(onSelectFolio);
  onSelectRef.current = onSelectFolio;

  const sceneStateRef = useRef<{
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    renderer: THREE.WebGLRenderer;
    ringGroup: THREE.Group;
    folioGroup: THREE.Group;
    sweepMesh: THREE.Mesh;
    sweepProgress: number;
    targetRingRotY: number;
    currentRingRotY: number;
    lastMaxSeq: number;
    folioMeshes: Array<{ mesh: THREE.Mesh; folio: MglruFolioSnapshot }>;
    orbitTheta: number;
    orbitPhi: number;
    orbitRadius: number;
    dragging: boolean;
    lastX: number;
    lastY: number;
    raycaster: THREE.Raycaster;
    pointer: THREE.Vector2;
  } | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      setWebglError(true);
      return;
    }

    const width = el.clientWidth || 640;
    const height = el.clientHeight || 370;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.setClearColor(0x08090a, 1);
    el.replaceChildren(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 100);

    // Crisp matte architectural studio lighting (no washed-out neon bloom)
    const ambient = new THREE.AmbientLight(0xd4d4cc, 0.78);
    scene.add(ambient);

    const keyLight = new THREE.DirectionalLight(0xf8fafc, 1.05);
    keyLight.position.set(7, 13, 8);
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x4ade80, 0.45);
    rimLight.position.set(-8, 5, -7);
    scene.add(rimLight);

    // Subtle CAD floor graticule
    const grid = new THREE.GridHelper(16, 24, 0x262b32, 0x15181c);
    grid.position.y = -0.06;
    scene.add(grid);

    const ringGroup = new THREE.Group();
    scene.add(ringGroup);

    // Matte graphite cylinder platter
    const platterGeo = new THREE.CylinderGeometry(4.6, 4.78, 0.2, 64);
    const platterMat = new THREE.MeshStandardMaterial({
      color: 0x111417,
      metalness: 0.35,
      roughness: 0.65,
    });
    const platter = new THREE.Mesh(platterGeo, platterMat);
    platter.position.y = -0.1;
    ringGroup.add(platter);

    // Center hub
    const hubGeo = new THREE.CylinderGeometry(1.1, 1.18, 0.3, 48);
    const hubMat = new THREE.MeshStandardMaterial({
      color: 0x171b20,
      metalness: 0.4,
      roughness: 0.55,
    });
    const hub = new THREE.Mesh(hubGeo, hubMat);
    hub.position.y = 0.04;
    ringGroup.add(hub);

    // Concentric calibration rings
    for (const r of [1.4, 2.75, 4.15, 4.64]) {
      const ringGeo = new THREE.RingGeometry(r - 0.014, r + 0.014, 72);
      const ringMat = new THREE.MeshBasicMaterial({
        color: r === 4.64 ? 0x3b424d : 0x22272f,
        side: THREE.DoubleSide,
      });
      const m = new THREE.Mesh(ringGeo, ringMat);
      m.rotation.x = -Math.PI / 2;
      m.position.y = 0.012;
      ringGroup.add(m);
    }

    // 4 quadrant divider ticks + outer sector rim bands
    const sectorColors = [0xef4444, 0xf59e0b, 0x38bdf8, 0x4ade80];
    for (let i = 0; i < 4; i++) {
      const angle = (i * Math.PI) / 2;
      const divGeo = new THREE.BoxGeometry(3.45, 0.03, 0.03);
      const divMat = new THREE.MeshBasicMaterial({ color: 0x343b46 });
      const div = new THREE.Mesh(divGeo, divMat);
      div.position.set(Math.cos(angle) * 2.9, 0.015, Math.sin(angle) * 2.9);
      div.rotation.y = -angle;
      ringGroup.add(div);

      const arcGeo = new THREE.RingGeometry(4.36, 4.54, 24, 1, angle + 0.06, Math.PI / 2 - 0.12);
      const arcMat = new THREE.MeshBasicMaterial({
        color: sectorColors[i],
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.72,
      });
      const arc = new THREE.Mesh(arcGeo, arcMat);
      arc.rotation.x = -Math.PI / 2;
      arc.position.y = 0.018;
      ringGroup.add(arc);
    }

    // Horizontal elevation wireframe threshold rings (refs=2 WORKINGSET, refs=3 ACTIVE, refs=7 MAX)
    for (const [refsLevel, col] of [
      [2, 0xf59e0b],
      [3, 0xf97316],
      [7, 0xef4444],
    ] as const) {
      const y = 0.15 + refsLevel * 0.34;
      const g = new THREE.TorusGeometry(4.42, 0.01, 8, 84);
      const mat = new THREE.MeshBasicMaterial({
        color: col,
        transparent: true,
        opacity: 0.28,
      });
      const torus = new THREE.Mesh(g, mat);
      torus.rotation.x = Math.PI / 2;
      torus.position.y = y;
      scene.add(torus);
    }

    const folioGroup = new THREE.Group();
    ringGroup.add(folioGroup);

    // Phosphor-green aging sweeper plane
    const sweepGeo = new THREE.PlaneGeometry(3.7, 2.9);
    const sweepMat = new THREE.MeshBasicMaterial({
      color: 0x4ade80,
      transparent: true,
      opacity: 0.0,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const sweepMesh = new THREE.Mesh(sweepGeo, sweepMat);
    sweepMesh.position.set(2.6, 1.45, 0);
    scene.add(sweepMesh);

    const st = {
      scene,
      camera,
      renderer,
      ringGroup,
      folioGroup,
      sweepMesh,
      sweepProgress: 1,
      targetRingRotY: 0,
      currentRingRotY: 0,
      lastMaxSeq: snapshot.maxSeq,
      folioMeshes: [] as Array<{ mesh: THREE.Mesh; folio: MglruFolioSnapshot }>,
      orbitTheta: 0.72,
      orbitPhi: 0.96,
      orbitRadius: 11.4,
      dragging: false,
      lastX: 0,
      lastY: 0,
      raycaster: new THREE.Raycaster(),
      pointer: new THREE.Vector2(-99, -99),
    };
    sceneStateRef.current = st;

    const canvas = renderer.domElement;

    const onPointerDown = (e: PointerEvent) => {
      st.dragging = true;
      st.lastX = e.clientX;
      st.lastY = e.clientY;
    };
    const onPointerMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      st.pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      st.pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

      if (st.dragging) {
        const dx = e.clientX - st.lastX;
        const dy = e.clientY - st.lastY;
        st.lastX = e.clientX;
        st.lastY = e.clientY;
        st.orbitTheta -= dx * 0.008;
        st.orbitPhi = Math.max(0.32, Math.min(1.42, st.orbitPhi - dy * 0.007));
      } else {
        st.raycaster.setFromCamera(st.pointer, st.camera);
        const hits = st.raycaster.intersectObjects(
          st.folioMeshes.map((x) => x.mesh),
          false
        );
        if (hits.length > 0) {
          const found = st.folioMeshes.find((x) => x.mesh === hits[0].object);
          setHovered(found ? found.folio : null);
          canvas.style.cursor = 'pointer';
        } else {
          setHovered(null);
          canvas.style.cursor = 'grab';
        }
      }
    };
    const onPointerUp = (e: PointerEvent) => {
      const wasClick =
        st.dragging && Math.abs(e.clientX - st.lastX) < 3 && Math.abs(e.clientY - st.lastY) < 3;
      st.dragging = false;
      if (wasClick) {
        st.raycaster.setFromCamera(st.pointer, st.camera);
        const hits = st.raycaster.intersectObjects(
          st.folioMeshes.map((x) => x.mesh),
          false
        );
        if (hits.length > 0) {
          const found = st.folioMeshes.find((x) => x.mesh === hits[0].object);
          if (found) onSelectRef.current(found.folio);
        }
      }
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      st.orbitRadius = Math.max(7.2, Math.min(16.5, st.orbitRadius + e.deltaY * 0.008));
    };

    canvas.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });

    const resizeObserver = new ResizeObserver(() => {
      const w = el.clientWidth || 640;
      const h = el.clientHeight || 370;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });
    resizeObserver.observe(el);

    let rafId = 0;
    const animate = () => {
      rafId = requestAnimationFrame(animate);

      if (autoRotateRef.current && !st.dragging) {
        st.orbitTheta += 0.0024;
      }

      st.currentRingRotY += (st.targetRingRotY - st.currentRingRotY) * 0.09;
      st.ringGroup.rotation.y = st.currentRingRotY;

      if (st.sweepProgress < 1) {
        st.sweepProgress = Math.min(1, st.sweepProgress + 0.032);
        const angle = st.sweepProgress * Math.PI * 2;
        st.sweepMesh.position.set(Math.cos(angle) * 2.7, 1.45, Math.sin(angle) * 2.7);
        st.sweepMesh.rotation.y = -angle + Math.PI / 2;
        (st.sweepMesh.material as THREE.MeshBasicMaterial).opacity =
          Math.sin(st.sweepProgress * Math.PI) * 0.38;
      } else {
        (st.sweepMesh.material as THREE.MeshBasicMaterial).opacity = 0;
      }

      camera.position.set(
        st.orbitRadius * Math.sin(st.orbitPhi) * Math.cos(st.orbitTheta),
        st.orbitRadius * Math.cos(st.orbitPhi) + 1.1,
        st.orbitRadius * Math.sin(st.orbitPhi) * Math.sin(st.orbitTheta)
      );
      camera.lookAt(0, 1.0, 0);

      renderer.render(scene, camera);
    };
    animate();

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      canvas.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('wheel', onWheel);
      renderer.dispose();
      sceneStateRef.current = null;
    };
  }, []);

  useEffect(() => {
    const st = sceneStateRef.current;
    if (!st) return;

    if (snapshot.maxSeq !== st.lastMaxSeq || snapshot.agedThisStep) {
      const deltaSeq = snapshot.maxSeq - st.lastMaxSeq;
      if (deltaSeq > 0) {
        st.targetRingRotY -= deltaSeq * (Math.PI / 2);
      }
      st.sweepProgress = 0;
      st.lastMaxSeq = snapshot.maxSeq;
    }

    while (st.folioGroup.children.length > 0) {
      const child = st.folioGroup.children.pop()!;
      if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments) {
        child.geometry.dispose();
        if (Array.isArray(child.material)) {
          child.material.forEach((m) => m.dispose());
        } else {
          child.material.dispose();
        }
      }
    }
    st.folioMeshes = [];

    const buckets: MglruFolioSnapshot[][] = [[], [], [], []];
    for (const g of snapshot.generations) {
      for (const f of g.folios) {
        const slot = Math.max(0, Math.min(3, f.flagAge));
        buckets[slot].push(f);
      }
    }

    const totalResident = buckets.reduce((acc, b) => acc + b.length, 0);
    const isDense = totalResident > 40;

    for (let q = 0; q < 4; q++) {
      const items = buckets[q];
      if (items.length === 0) continue;
      const baseAngle = q * (Math.PI / 2) + 0.1;
      const spanAngle = Math.PI / 2 - 0.2;

      // Concentric polar ring packing so 128p–256p fill quadrants cleanly with zero overlap
      const ringCount = Math.min(
        items.length,
        isDense
          ? Math.max(4, Math.min(8, Math.ceil(Math.sqrt(items.length * 0.75))))
          : Math.max(1, Math.min(4, Math.ceil(items.length / 5)))
      );
      const minR = 1.48;
      const maxR = 4.12;
      const ringRadii: number[] = [];
      for (let r = 0; r < ringCount; r++) {
        const t = ringCount > 1 ? r / (ringCount - 1) : 0.45;
        ringRadii.push(minR + t * (maxR - minR));
      }
      const totalRadiusWeight = ringRadii.reduce((a, b) => a + b, 0);
      const ringCaps = ringRadii.map((rad) =>
        Math.max(1, Math.round((rad / totalRadiusWeight) * items.length))
      );
      let assigned = ringCaps.reduce((a, b) => a + b, 0);
      let adjustIdx = ringCaps.length - 1;
      while (assigned < items.length) {
        ringCaps[adjustIdx]++;
        assigned++;
        adjustIdx = adjustIdx > 0 ? adjustIdx - 1 : ringCaps.length - 1;
      }
      while (assigned > items.length) {
        if (ringCaps[adjustIdx] > 1) {
          ringCaps[adjustIdx]--;
          assigned--;
        }
        adjustIdx = adjustIdx > 0 ? adjustIdx - 1 : ringCaps.length - 1;
      }

      const pillarSize =
        items.length > 50 ? 0.16 : items.length > 24 ? 0.2 : isDense ? 0.24 : 0.34;

      let cursor = 0;
      for (let r = 0; r < ringCount && cursor < items.length; r++) {
        const countInRing = Math.min(ringCaps[r], items.length - cursor);
        const radius = ringRadii[r];
        for (let col = 0; col < countInRing; col++) {
          const folio = items[cursor++];
          const frac = countInRing > 1 ? col / (countInRing - 1) : 0.5;
          const angle = baseAngle + frac * spanAngle;

          const height = Math.max(0.24, 0.2 + folio.refs * 0.34);
          const colorHex = TIER_HEX[Math.min(3, Math.max(0, folio.tier))];
          const isSelected = selectedFolioId === folio.pageId;

          const geo = new THREE.BoxGeometry(pillarSize, height, pillarSize);
          const mat = new THREE.MeshStandardMaterial({
            color: colorHex,
            emissive: colorHex,
            emissiveIntensity: isSelected ? 0.65 : folio.justPromoted ? 0.45 : 0.14,
            metalness: 0.2,
            roughness: 0.45,
            transparent: true,
            opacity: 0.88,
          });

          const mesh = new THREE.Mesh(geo, mat);
          mesh.position.set(
            Math.cos(angle) * radius,
            height / 2 + 0.02,
            Math.sin(angle) * radius
          );
          mesh.rotation.y = -angle;
          st.folioGroup.add(mesh);
          st.folioMeshes.push({ mesh, folio });

          // Crisp CAD edge outline (always on selected & lazy-promoted, or all in non-dense mode)
          if (!isDense || isSelected || folio.lazyPromoted) {
            const edgeGeo = new THREE.EdgesGeometry(geo);
            const edgeMat = new THREE.LineBasicMaterial({
              color: isSelected || folio.lazyPromoted ? 0x4ade80 : 0x0a0b0c,
              transparent: true,
              opacity: isSelected || folio.lazyPromoted ? 0.95 : 0.55,
            });
            const edges = new THREE.LineSegments(edgeGeo, edgeMat);
            edges.position.copy(mesh.position);
            edges.rotation.copy(mesh.rotation);
            st.folioGroup.add(edges);
          }

          // PTE A=1 crisp green cube beacon
          if (folio.pteAccessed) {
            const dotSize = Math.max(0.08, pillarSize * 0.42);
            const dotGeo = new THREE.BoxGeometry(dotSize, dotSize, dotSize);
            const dotMat = new THREE.MeshBasicMaterial({ color: 0x4ade80 });
            const dot = new THREE.Mesh(dotGeo, dotMat);
            dot.position.set(mesh.position.x, height + 0.16, mesh.position.z);
            st.folioGroup.add(dot);
          }
        }
      }
    }
  }, [snapshot, selectedFolioId]);

  if (webglError) {
    return (
      <div className="k-panel flex h-[370px] flex-col items-center justify-center p-6 text-center font-mono text-xs text-[#7a818c]">
        <p>WebGL unavailable — 2D Phase Space &amp; Live Arena remain active.</p>
      </div>
    );
  }

  return (
    <div className="k-panel relative flex flex-col overflow-hidden">
      <div className="k-panel-bar flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 font-mono text-[11px]">
        <div className="flex items-center gap-2">
          <span className="font-bold text-[#4ade80]">[3D]</span>
          <span className="font-semibold uppercase text-[#e2e2dc]">
            GENERATION RING &amp; AGING SWEEPER
          </span>
          <span className="border border-[#2b3038] bg-[#08090a] px-1.5 py-0 text-[10px] text-[#8c929b]">
            {snapshot.kind === 'mglru_fg_rd'
              ? 'mglru-fgrd'
              : snapshot.kind === 'mglru_fg'
                ? 'mglru-fg'
                : 'mglru-linux-7.4'}
          </span>
        </div>

        <div className="flex items-center gap-1 text-[10px]">
          <button
            type="button"
            onClick={() => setAutoRotate((v) => !v)}
            className={`border px-2 py-0.5 transition-colors ${
              autoRotate
                ? 'border-[#38bdf8]/50 bg-[#38bdf8]/12 text-[#7dd3fc]'
                : 'border-[#262b32] bg-[#0a0b0d] text-[#6d7480]'
            }`}
          >
            orbit={autoRotate ? '1' : '0'}
          </button>
          <button
            type="button"
            onClick={onTriggerAging}
            className="border border-[#4ade80]/55 bg-[#4ade80]/12 px-2 py-0.5 font-semibold text-[#4ade80] hover:bg-[#4ade80]/25"
          >
            PULSE_AGE
          </button>
        </div>
      </div>

      <div className="relative h-[370px] w-full bg-[#08090a]">
        <div ref={containerRef} className="h-full w-full" />

        {/* Technical CAD Legend Overlay */}
        <div className="pointer-events-none absolute top-2.5 left-2.5 flex flex-col gap-0.5 border border-[#23272e] bg-[#0a0c0e]/92 px-2.5 py-1.5 font-mono text-[9.5px] tabular-nums">
          <div className="mb-0.5 border-b border-[#1e2228] pb-0.5 text-[9px] uppercase text-[#666d78]">
            Z_AXIS = refs (0..{snapshot.kind === 'mglru_base' ? '4' : '7'})
          </div>
          <div className="text-[#fca5a5]">■ Q0 min_seq ({snapshot.minSeq}) evict</div>
          <div className="text-[#fde68a]">■ Q1 min+1 expiring</div>
          <div className="text-[#bae6fd]">■ Q2 max-1 warm/active</div>
          <div className="text-[#86efac]">■ Q3 max_seq ({snapshot.maxSeq}) youngest</div>
        </div>

        {/* Bottom Status Bar */}
        <div className="pointer-events-none absolute right-2.5 bottom-2.5 border border-[#23272e] bg-[#0a0c0e]/92 px-2.5 py-1 font-mono text-[10px] text-[#c8cdd5]">
          {hovered ? (
            <div className="flex items-center gap-2.5 tabular-nums">
              <span className="font-bold text-[#4ade80]">{hovered.label}</span>
              <span>gen={hovered.flagGen}</span>
              <span className="text-[#f59e0b]">refs={hovered.refs}</span>
              <span className="text-[#ef4444]">T{hovered.tier}</span>
              <span>{hovered.activeMetric ? 'ACTIVE' : 'INACTIVE'}</span>
              {hovered.lazyPromoted && <span className="text-[#4ade80]">[LAZY]</span>}
            </div>
          ) : (
            <span className="text-[#666d78]">
              drag=orbit │ wheel=zoom │ click_prism=decode folio-&gt;flags
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
