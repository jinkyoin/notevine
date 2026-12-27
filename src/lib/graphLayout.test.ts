import { describe, expect, it } from "vitest";
import { degrees, folderGroups, frameCamera, inFolder, initialLayout, project, stepLayout, unproject } from "./graphLayout";

const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

describe("graph layout", () => {
  it("pulls linked notes together and keeps unlinked ones apart", () => {
    const pts = initialLayout(4);
    const edges: [number, number][] = [[0, 1]];
    for (let t = 0; t < 300; t++) stepLayout(pts, edges, 1 - t / 300);
    expect(dist(pts[0], pts[1])).toBeLessThan(dist(pts[2], pts[3]));
    for (const p of pts) expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
  });

  it("separates notes that start on the same spot", () => {
    const pts = [
      { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0 },
      { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0 },
    ];
    stepLayout(pts, [], 1);
    expect(dist(pts[0], pts[1])).toBeGreaterThan(0);
  });

  it("finds a folder's notes, not those of a folder whose name starts the same", () => {
    expect([...inFolder(["일/a.md", "일지/b.md", "일/가/c.md", "일.md"], "일")]).toEqual([0, 2]);
  });

  it("spreads a 3D graph in depth and keeps a flat one flat", () => {
    const depth = (solid: boolean) => {
      const pts = initialLayout(40, solid);
      for (let t = 0; t < 300; t++) stepLayout(pts, [[0, 1], [1, 2]], 1 - t / 300);
      const span = (axis: "x" | "y" | "z") => Math.max(...pts.map((p) => p[axis])) - Math.min(...pts.map((p) => p[axis]));
      return span("z") / span("x");
    };
    expect(depth(false)).toBe(0);
    expect(depth(true)).toBeGreaterThan(0.6);
  });

  it("shows nearer notes larger, and moves a dragged note with the pointer", () => {
    const pts = initialLayout(30, true);
    const cam = frameCamera(pts, pts, 0, 0);
    const at = (z: number) => project({ ...cam.pivot, z: cam.pivot.z + z }, cam);
    expect(at(50).s).toBeGreaterThan(at(-50).s);
    expect(at(50).near).toBeGreaterThan(at(-50).near);

    const turned = { ...cam, yaw: 0.9, pitch: -0.4 };
    const by = unproject(12, -7, turned);
    const p = project({ x: cam.pivot.x + by.x, y: cam.pivot.y + by.y, z: cam.pivot.z + by.z }, turned);
    expect([p.x, p.y, p.s].map((v) => Math.round(v * 1000) / 1000)).toEqual([12, -7, 1]);
  });

  it("colors notes by the folder right under the shown one, the user's own color first", () => {
    const paths = ["2.나/a.md", "10.다/b.md", "1.가/하위/c.md", "밖.md"];
    expect([...folderGroups(paths, "", { "2.나": "#e03131" })]).toEqual([
      ["1.가", "var(--graph-1)"],
      ["2.나", "#e03131"],
      ["10.다", "var(--graph-2)"],
    ]);
    expect([...folderGroups(["1.가/하위/c.md", "1.가/d.md"], "1.가", {}).keys()]).toEqual(["1.가/하위"]);
    expect(folderGroups(Array.from({ length: 12 }, (_, i) => `f${i}/a.md`), "", {}).size).toBe(8);
  });

  it("counts links per note", () => {
    expect(degrees(3, [[0, 1], [0, 2]])).toEqual([2, 1, 1]);
  });
});
