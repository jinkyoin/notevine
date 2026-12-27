// 그래프 뷰 (FR-UI-05)의 배치: 링크는 당기고 노트끼리는 밀어내는 단순한 힘 배치.
// 3D도 같은 계산을 쓴다: 평면 그래프는 z가 모두 0이라 그대로 평면에 남는다.

export interface Point {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
}

/** How a 3D graph is looked at: turned by yaw and pitch (radians) around `pivot`, from `dist` away. */
export interface Camera {
  yaw: number;
  pitch: number;
  pivot: { x: number; y: number; z: number };
  dist: number;
}

/** Starting positions on a spiral (in a ball for 3D), so the same graph always starts the same way. */
export function initialLayout(n: number, solid = false): Point[] {
  if (solid)
    return Array.from({ length: n }, (_, i) => {
      const r = 45 * Math.cbrt(i + 0.5);
      const a = i * 2.39996;
      const y = 1 - 2 * ((i * Math.SQRT2 + 0.5) % 1);
      const flat = Math.sqrt(1 - y * y);
      return { x: r * flat * Math.cos(a), y: r * y, z: r * flat * Math.sin(a), vx: 0, vy: 0, vz: 0 };
    });
  return Array.from({ length: n }, (_, i) => {
    const r = 30 * Math.sqrt(i + 0.5);
    const a = i * 2.39996; // golden angle
    return { x: r * Math.cos(a), y: r * Math.sin(a), z: 0, vx: 0, vy: 0, vz: 0 };
  });
}

const LINK = 70; // rest length of a link
const REPEL = 1200;
const CENTER = 0.03;

/**
 * Moves the points one step; `heat` (1 → 0) scales the moves so the layout settles.
 * Returns how far the points moved in total.
 */
export function stepLayout(pts: Point[], edges: [number, number][], heat: number): number {
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    for (let j = i + 1; j < n; j++) {
      const b = pts[j];
      let dx = a.x - b.x;
      let dy = a.y - b.y;
      const dz = a.z - b.z;
      let d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < 0.01) {
        dx = (i - j) * 0.1;
        dy = 0.1;
        d2 = dx * dx + dy * dy;
      }
      if (d2 > 250000) continue; // far apart: no push
      const f = REPEL / d2;
      a.vx += dx * f * 0.5;
      a.vy += dy * f * 0.5;
      a.vz += dz * f * 0.5;
      b.vx -= dx * f * 0.5;
      b.vy -= dy * f * 0.5;
      b.vz -= dz * f * 0.5;
    }
  }
  for (const [i, j] of edges) {
    const a = pts[i];
    const b = pts[j];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = b.z - a.z;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    const f = ((d - LINK) / d) * 0.1;
    a.vx += dx * f;
    a.vy += dy * f;
    a.vz += dz * f;
    b.vx -= dx * f;
    b.vy -= dy * f;
    b.vz -= dz * f;
  }
  let moved = 0;
  for (const p of pts) {
    p.vx -= p.x * CENTER;
    p.vy -= p.y * CENTER;
    p.vz -= p.z * CENTER;
    const vx = Math.max(-30, Math.min(30, p.vx * heat));
    const vy = Math.max(-30, Math.min(30, p.vy * heat));
    const vz = Math.max(-30, Math.min(30, p.vz * heat));
    p.x += vx;
    p.y += vy;
    p.z += vz;
    moved += Math.abs(vx) + Math.abs(vy) + Math.abs(vz);
    p.vx *= 0.5;
    p.vy *= 0.5;
    p.vz *= 0.5;
  }
  return moved;
}

/** Turns around the middle of `around` and stands far enough back that no point of `all` is behind the viewer. */
export function frameCamera(all: Point[], around: Point[], yaw: number, pitch: number): Camera {
  const mid = (axis: "x" | "y" | "z") => around.reduce((s, p) => s + p[axis], 0) / Math.max(around.length, 1);
  const pivot = { x: mid("x"), y: mid("y"), z: mid("z") };
  const reach = all.reduce((m, p) => Math.max(m, Math.hypot(p.x - pivot.x, p.y - pivot.y, p.z - pivot.z)), 100);
  return { yaw, pitch, pivot, dist: reach * 2.5 };
}

/** Where a point is seen: x and y before zooming, `s` its size (1 at the pivot), `near` from 0 (back) to 1 (front). */
export function project(p: { x: number; y: number; z: number }, cam: Camera): { x: number; y: number; s: number; near: number } {
  const [dx, dy, dz] = [p.x - cam.pivot.x, p.y - cam.pivot.y, p.z - cam.pivot.z];
  const side = dx * Math.cos(cam.yaw) + dz * Math.sin(cam.yaw);
  const depth = dz * Math.cos(cam.yaw) - dx * Math.sin(cam.yaw);
  const up = dy * Math.cos(cam.pitch) - depth * Math.sin(cam.pitch);
  const front = dy * Math.sin(cam.pitch) + depth * Math.cos(cam.pitch);
  // A note dragged far out never gets behind the viewer.
  const s = cam.dist / Math.max(cam.dist - front, cam.dist * 0.2);
  return { x: side * s, y: up * s, s, near: Math.min(1, Math.max(0, 0.5 + (front / cam.dist) * 1.25)) };
}

/** The move in the graph that shows as (x, y) on the screen plane, for a note at size 1. */
export function unproject(x: number, y: number, cam: Camera): { x: number; y: number; z: number } {
  const depth = -y * Math.sin(cam.pitch);
  return {
    x: x * Math.cos(cam.yaw) - depth * Math.sin(cam.yaw),
    y: y * Math.cos(cam.pitch),
    z: x * Math.sin(cam.yaw) + depth * Math.cos(cam.yaw),
  };
}

/** Zoom and offset that fit all points in a w×h box, zooming in at most to `max`. */
export function fitView(pts: { x: number; y: number }[], w: number, h: number, max = 1.2): { x: number; y: number; k: number } {
  if (!pts.length) return { x: 0, y: 0, k: 1 };
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  // Room for labels under the dots.
  const k = Math.min(max, (w - 120) / Math.max(x1 - x0, 1), (h - 80) / Math.max(y1 - y0, 1));
  return { k, x: (-(x0 + x1) / 2) * k, y: (-(y0 + y1) / 2) * k };
}

/** Positions in `paths` of the notes in `folder`, subfolders included. */
export function inFolder(paths: string[], folder: string): Set<number> {
  return new Set(paths.flatMap((p, i) => (p.startsWith(folder + "/") ? [i] : [])));
}

/** Colors for folders without one of their own (App.css `--graph-1`…); more folders than this share the plain color. */
export const FOLDER_SLOTS = 8;

/** The folders right under `folder` that hold notes, with the CSS color of each. */
export function folderGroups(paths: string[], folder: string, own: Record<string, string>): Map<string, string> {
  const names = new Set<string>();
  for (const p of paths) {
    const g = groupOf(p, folder);
    if (g) names.add(g);
  }
  const out = new Map<string, string>();
  let slot = 0;
  for (const g of [...names].sort((a, b) => a.localeCompare(b, "ko", { numeric: true }))) {
    if (own[g]) out.set(g, own[g]);
    else if (slot < FOLDER_SLOTS) out.set(g, `var(--graph-${++slot})`);
  }
  return out;
}

/** The folder right under `folder` a note is in; null for a note in `folder` itself. */
export function groupOf(path: string, folder: string): string | null {
  const from = folder ? folder.length + 1 : 0;
  const end = path.indexOf("/", from);
  return end < 0 ? null : path.slice(0, end);
}

/** Number of links per node. */
export function degrees(n: number, edges: [number, number][]): number[] {
  const deg = new Array<number>(n).fill(0);
  for (const [a, b] of edges) {
    deg[a]++;
    deg[b]++;
  }
  return deg;
}
