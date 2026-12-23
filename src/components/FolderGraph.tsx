// 그래프 뷰 (FR-UI-05): 폴더 안 노트를 점으로, 노트 사이 링크를 선으로 그린다. 끌어서 이동, 휠로 확대, 누르면 노트가 열린다.
// 파일 트리에서 폴더를 누르면 그 폴더의 노트를 강조한다.
import { useEffect, useMemo, useRef, useState } from "react";
import { api, type LinkGraph } from "../api";
import { runCommand } from "../commands";
import { useApp } from "../store";
import { degrees, fitView, inFolder, initialLayout, stepLayout, type Point } from "../lib/graphLayout";
import { baseName } from "../lib/tree";

import { tx } from "../i18n";
const TICKS = 300;
/** Name of the guide note the base structure puts in each PARA folder (workspace.rs GUIDE_NOTE). */
const GUIDE_NOTE = "_안내.md";

type Drag = { kind: "pan"; x: number; y: number; moved: boolean } | { kind: "node"; i: number; moved: boolean };

export function FolderGraph({ folder }: { folder: string }) {
  const savedSeq = useApp((s) => s.savedSeq);
  const externalSeq = useApp((s) => s.externalSeq);
  // Changes when indexing a newly opened folder finishes.
  const indexed = useApp((s) => s.notes);
  const openPath = useApp((s) => s.openPath);
  const [graph, setGraph] = useState<LinkGraph | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hideLonely, setHideLonely] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const [, redraw] = useState(0);
  const [size, setSize] = useState({ w: 800, h: 600 });
  const pts = useRef<Point[]>([]);
  const lastPaths = useRef<string[]>([]);
  const drag = useRef<Drag | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const fit = (only?: Set<number> | null) =>
    setView(fitView(only?.size ? pts.current.filter((_, i) => only.has(i)) : pts.current, sizeRef.current.w, sizeRef.current.h));

  // The folder that stands out goes with the picture it was picked for.
  const focus = useApp((s) => s.graphFocus);
  const root = useApp((s) => s.vault?.root);
  const unfocus = () => useApp.setState({ graphFocus: null });
  useEffect(() => unfocus, [folder, root]);

  useEffect(() => {
    let live = true;
    api
      .linkGraph(folder)
      .then((g) => live && (setGraph(g), setError(null)))
      .catch((e) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [folder, savedSeq, externalSeq, indexed]);

  // Notes and links shown: all, or only the linked ones.
  const templates = useApp((s) => s.config.template_folder);
  const shown = useMemo(() => {
    if (!graph) return null;
    // Like the board and calendar, leave out the base structure's "_안내" notes and the templates.
    const work = graph.nodes.map(
      (n) => !n.path.endsWith("/" + GUIDE_NOTE) && n.path !== GUIDE_NOTE && (folder === templates || !n.path.startsWith(templates + "/")),
    );
    const deg = degrees(
      graph.nodes.length,
      graph.edges.filter(([a, b]) => work[a] && work[b]),
    );
    const keep = graph.nodes.map((_, i) => work[i] && (!hideLonely || deg[i] > 0));
    const index = new Map<number, number>();
    const nodes: (LinkGraph["nodes"][number] & { deg: number })[] = [];
    graph.nodes.forEach((n, i) => {
      if (!keep[i]) return;
      index.set(i, nodes.length);
      nodes.push({ ...n, deg: deg[i] });
    });
    const edges = graph.edges.filter(([a, b]) => keep[a] && keep[b]).map(([a, b]): [number, number] => [index.get(a)!, index.get(b)!]);
    return { nodes, edges };
  }, [graph, hideLonely, folder, templates]);

  const focused = useMemo(() => {
    const set = focus && shown ? inFolder(shown.nodes.map((n) => n.path), focus.folder) : null;
    return set?.size ? set : null;
  }, [focus, shown]);
  const focusedRef = useRef(focused);
  focusedRef.current = focused;

  // Lay out again from scratch when the graph changes, a few steps per frame.
  useEffect(() => {
    if (!shown) return;
    const prev = new Map(pts.current.map((p, i) => [lastPaths.current[i], p]));
    const start = initialLayout(shown.nodes.length);
    // Keep where known notes were, so a save doesn't reshuffle the picture.
    pts.current = shown.nodes.map((n, i) => prev.get(n.path) ?? start[i]);
    lastPaths.current = shown.nodes.map((n) => n.path);
    const known = prev.size > 0 && shown.nodes.every((n) => prev.has(n.path));
    let tick = known ? TICKS - 40 : 0;
    let frame = 0;
    const perFrame = shown.nodes.length > 600 ? 1 : 3;
    const run = () => {
      for (let s = 0; s < perFrame && tick < TICKS; s++, tick++) {
        if (stepLayout(pts.current, shown.edges, 1 - tick / TICKS) < 0.05 * shown.nodes.length) tick = TICKS;
      }
      redraw((n) => n + 1);
      if (tick < TICKS) frame = requestAnimationFrame(run);
      // A new picture is framed once it settles; one that only changed a little stays put.
      else if (!known) fit(focusedRef.current);
    };
    frame = requestAnimationFrame(run);
    return () => cancelAnimationFrame(frame);
  }, [shown]);

  // Every pick of a folder brings its notes into view, also of the same one again. After the layout
  // effect, which puts the points of a new graph in place.
  const ready = shown !== null;
  useEffect(() => {
    if (!focus || !ready) return;
    if (focusedRef.current) return fit(focusedRef.current);
    unfocus();
    useApp.getState().toast(tx("지금 그래프에 보이는 노트가 이 폴더에 없습니다: {0}", focus.folder));
  }, [focus, ready]);

  // Wheel zoom around the pointer; React's onWheel is passive, so listen directly.
  useEffect(() => {
    const el = svg.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const mx = e.clientX - r.left - r.width / 2;
      const my = e.clientY - r.top - r.height / 2;
      setView((v) => {
        const k = Math.min(4, Math.max(0.2, v.k * Math.exp(-e.deltaY * 0.0015)));
        return { k, x: mx - ((mx - v.x) * k) / v.k, y: my - ((my - v.y) * k) / v.k };
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth || 800, h: el.clientHeight || 600 }));
    ro.observe(el);
    return () => {
      el.removeEventListener("wheel", onWheel);
      ro.disconnect();
    };
  }, [shown]);

  if (error) return <p className="error pad">{tx("그래프를 만들지 못했습니다: {0}", error)}</p>;
  if (!shown) return null;

  const { nodes, edges } = shown;
  const near = new Set<number>();
  if (hover !== null) for (const [a, b] of edges) if (a === hover || b === hover) near.add(a === hover ? b : a);
  const radius = (deg: number) => 4 + Math.min(10, Math.sqrt(deg) * 2.2);
  const toGraph = (e: React.PointerEvent) => {
    const r = svg.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left - r.width / 2 - view.x) / view.k, y: (e.clientY - r.top - r.height / 2 - view.y) / view.k };
  };

  return (
    <div className="graph">
      <div className="board-bar">
        <span className="muted small">
          {tx("노트 {0}개 · 링크 {1}개", nodes.length, edges.length)}
        </span>
        <label className="muted small">
          <input type="checkbox" checked={hideLonely} onChange={(e) => setHideLonely(e.target.checked)} /> {" "}{tx("링크 없는 노트 숨기기")}
        </label>
        {focused && (
          <button className="btn ghost small graph-focus" title={tx("강조 풀기: {0}", focus!.folder)} onClick={unfocus}>
            {tx("강조: {0} · 노트 {1}개", baseName(focus!.folder), focused.size)} ✕
          </button>
        )}
        <span className="spacer" />
        <button className="btn ghost small" title={tx("노트 이름이 링크 없이 적힌 곳을 모아 링크로 바꿉니다")} onClick={() => runCommand("links.candidates")}>
          {tx("연결 후보 모아 보기")}
        </button>
        <button className="btn ghost small" onClick={() => fit()}>
          {tx("화면에 맞추기")}
        </button>
      </div>
      {!nodes.length ? (
        <p className="muted pad">{tx("보여 줄 노트가 없습니다.")}</p>
      ) : (
        <svg
          ref={svg}
          className="graph-canvas"
          viewBox={`0 0 ${size.w} ${size.h}`}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            (e.target as Element).setPointerCapture?.(e.pointerId);
            const i = Number((e.target as Element).getAttribute("data-i") ?? NaN);
            drag.current = Number.isNaN(i) ? { kind: "pan", x: e.clientX - view.x, y: e.clientY - view.y, moved: false } : { kind: "node", i, moved: false };
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (!d) return;
            // A hand that shakes a little while clicking an empty spot doesn't move the picture.
            if (d.kind === "pan" && !d.moved && Math.hypot(e.clientX - d.x - view.x, e.clientY - d.y - view.y) < 4) return;
            d.moved = true;
            if (d.kind === "pan") setView((v) => ({ ...v, x: e.clientX - d.x, y: e.clientY - d.y }));
            else {
              const p = pts.current[d.i];
              Object.assign(p, toGraph(e), { vx: 0, vy: 0 });
              redraw((n) => n + 1);
            }
          }}
          onPointerUp={(e) => {
            const d = drag.current;
            drag.current = null;
            if (d?.kind === "pan" && !d.moved) unfocus();
            if (d?.kind === "node" && !d.moved) {
              useApp.getState().openNote(nodes[d.i].path, undefined, undefined, { newTab: e.ctrlKey || e.metaKey });
            }
          }}
        >
          <g transform={`translate(${size.w / 2 + view.x} ${size.h / 2 + view.y}) scale(${view.k})`}>
            <g className="graph-edges">
              {edges.map(([a, b]) => {
                const p = pts.current[a];
                const q = pts.current[b];
                if (!p || !q) return null;
                const cls = hover !== null ? (a === hover || b === hover ? "on" : "") : focused && !focused.has(a) && !focused.has(b) ? "dim" : "";
                return <line key={`${a}-${b}`} x1={p.x} y1={p.y} x2={q.x} y2={q.y} className={cls} />;
              })}
            </g>
            {nodes.map((n, i) => {
              const p = pts.current[i];
              if (!p) return null;
              const r = radius(n.deg);
              const lit = hover !== null ? hover === i || near.has(i) : !!focused?.has(i);
              const dim = (hover !== null || focused !== null) && !lit;
              const named = lit && (hover !== null || focused!.size <= 60);
              const label = nodes.length <= 60 || named || n.path === openPath || view.k >= 1.4 || (n.deg >= 3 && view.k >= 0.8);
              return (
                <g
                  key={n.path}
                  className={`graph-node${n.path === openPath ? " current" : ""}${dim ? " dim" : ""}${lit ? " lit" : ""}`}
                  transform={`translate(${p.x} ${p.y})`}
                  onPointerEnter={() => setHover(i)}
                  onPointerLeave={() => setHover(null)}
                >
                  <circle r={r} data-i={i}>
                    <title>{n.path}</title>
                  </circle>
                  {label && (
                    <text y={r + 11} fontSize={11 / Math.max(view.k, 0.6)}>
                      {n.title}
                    </text>
                  )}
                </g>
              );
            })}
          </g>
        </svg>
      )}
    </div>
  );
}
