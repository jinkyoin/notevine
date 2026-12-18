// @vitest-environment jsdom
// jsdom has no layout: sizes are given here. How it looks was checked in headless Edge.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pinSheet, pinSheets, placeTall, revealCell, type SheetSpot } from "./sheetBox";

let resized: (() => void)[];
beforeEach(() => {
  resized = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(run: () => void) {
        resized.push(run);
      }
      observe() {}
    },
  );
  Element.prototype.scrollTo = function (this: Element, o?: ScrollToOptions | number) {
    if (typeof o === "object") Object.assign(this, { scrollLeft: o.left, scrollTop: o.top });
  } as Element["scrollTo"];
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const set = (e: Element, sizes: Record<string, unknown>) => {
  for (const [k, value] of Object.entries(sizes)) Object.defineProperty(e, k, { value, configurable: true });
};
const rect = (x: number, y: number, w: number, h: number) => ({ getBoundingClientRect: () => new DOMRect(x, y, w, h) });

/** A box of 400x300 at (0, 0) holding a sheet of `w` x `h`; its first column is `first` wide, a row `row` high. */
function sheet(w: number, h: number, first = 80, row = 30, editor = false) {
  const tr = `<tr>${"<td></td>".repeat(4)}</tr>`;
  document.body.innerHTML = `<div class="sheet-box"><table class="${editor ? "cm-sheet-grid" : "sheet-block"}"><thead>${tr}</thead><tbody>${tr.repeat(5)}</tbody></table></div>`;
  const box = document.body.firstElementChild as HTMLElement;
  set(box, { clientWidth: 400, clientHeight: 300, scrollWidth: w, scrollHeight: h, ...rect(0, 0, 400, 300) });
  for (const r of box.querySelectorAll("tr")) {
    set(r, rect(0, 0, w, row));
    [...r.cells].forEach((c, i) => set(c, rect(0, 0, i ? 100 : first, row)));
  }
  return box;
}
const classes = (box: HTMLElement) => ["scrolls", "pin-head", "pin-col"].filter((c) => box.classList.contains(c)).join(" ");
const shown = (box: HTMLElement, spot: SheetSpot = { left: 0, top: 0 }) => {
  pinSheet(box, spot);
  resized.forEach((run) => run());
  return classes(box);
};

describe("what stays in place", () => {
  it("is nothing for a sheet that fits", () => expect(shown(sheet(400, 300))).toBe(""));
  it("is the heading and the first column of a sheet larger both ways", () => expect(shown(sheet(900, 900))).toBe("scrolls pin-head pin-col"));
  it("is only the heading of a long, narrow sheet", () => expect(shown(sheet(400, 900))).toBe("scrolls pin-head"));
  it("is not a first column taking over half the box", () => expect(shown(sheet(900, 900, 201))).toBe("scrolls pin-head"));
  it("is not a heading taking over half the box", () => expect(shown(sheet(900, 900, 80, 151))).toBe("scrolls pin-col"));
  it("counts the row numbers and column letters of the editor's grid", () => {
    expect(shown(sheet(900, 900, 80, 30, true))).toBe("scrolls pin-head pin-col"); // 80 + 100
    expect(shown(sheet(900, 900, 101, 30, true))).toBe("scrolls pin-head"); // 101 + 100
  });
  it("follows the box as it changes size", () => {
    const box = sheet(900, 900);
    expect(shown(box)).toBe("scrolls pin-head pin-col");
    set(box, { clientWidth: 1000, clientHeight: 1000 });
    resized.forEach((run) => run());
    expect(classes(box)).toBe("");
  });
});

describe("where a sheet is scrolled", () => {
  it("is given back when it is shown, and kept up to date, but not from a hidden box", () => {
    const box = sheet(900, 900);
    const spot = { left: 120, top: 340 };
    shown(box, spot);
    expect([box.scrollLeft, box.scrollTop]).toEqual([120, 340]);
    box.scrollTop = 500;
    box.dispatchEvent(new Event("scroll"));
    expect(spot).toEqual({ left: 120, top: 500 });
    set(box, { clientHeight: 0 });
    box.scrollTop = 0;
    box.dispatchEvent(new Event("scroll"));
    expect(spot).toEqual({ left: 120, top: 500 });
    set(box, { clientHeight: 300 });
    shown(box, spot);
    expect(box.scrollTop).toBe(500);
  });

  it("is kept for each sheet of the read view, those of embedded notes apart", () => {
    const one = '<div class="sheet-box"><table></table></div>';
    document.body.innerHTML = `${one}<div class="note-embed-body" data-from="b.md">${one}</div>${one}`;
    const spots = new Map<string, SheetSpot>();
    pinSheets(document.body, spots);
    expect([...spots.keys()]).toEqual(["#0", "b.md#0", "#1"]);
  });
});

describe("revealCell", () => {
  /** Puts cell (r, c) at `x`, `y` on the page, as if scrolled there. */
  const reveal = (r: number, c: number, x: number, y: number, first = c === 0) => {
    const box = sheet(2000, 2000);
    shown(box);
    box.style.scrollPadding = "30px 0px 0px 80px"; // jsdom splits the shorthand only when set like this
    Object.defineProperty(box.style, "scrollPaddingTop", { value: "30px" });
    Object.defineProperty(box.style, "scrollPaddingLeft", { value: "80px" });
    box.scrollLeft = box.scrollTop = 500;
    const cell = box.querySelectorAll("tr")[r].cells[c];
    if (first) cell.classList.add("sheet-first");
    set(cell, rect(x, y, 100, 30));
    revealCell(box, cell);
    return [box.scrollLeft - 500, box.scrollTop - 500];
  };
  it("doesn't move for a cell in sight", () => expect(reveal(3, 2, 150, 100)).toEqual([0, 0]));
  it("moves just enough right and down", () => expect(reveal(3, 2, 350, 290)).toEqual([50, 20]));
  it("going left and up, clears the pinned column and heading", () => expect(reveal(3, 2, 20, 10)).toEqual([-60, -20]));
  it("leaves the direction a cell is pinned in alone", () => {
    expect(reveal(3, 0, 0, 10)).toEqual([0, -20]);
    expect(reveal(0, 2, 20, 0)).toEqual([-60, 0]);
  });
  it("doesn't take the second column for the first where a merged cell covers that one", () =>
    expect(reveal(3, 0, 20, 100, false)).toEqual([-60, 0]));
});

describe("placeTall", () => {
  /** A merged cell `high`, in a box of 300 whose pinned heading takes 60. */
  const placed = (high: number) => {
    const box = sheet(400, 2000, 80, 30, true);
    Object.defineProperty(box.style, "scrollPaddingTop", { value: "60px" });
    const td = box.querySelectorAll("tr")[2].cells[1];
    td.classList.add("cm-sheet-merged");
    td.append(document.createElement("input"));
    set(td, rect(0, 0, 100, high));
    placeTall(box);
    return { box, td, input: td.firstElementChild as HTMLElement };
  };
  it("has the text of a merged cell too high for the box follow along, under the heading", () => {
    const { td, input } = placed(241);
    expect([td.classList.contains("tall"), input.style.top]).toEqual([true, "60px"]);
  });
  it("leaves one that fits alone, also when it was too high before", () => {
    expect(placed(240).td.classList.contains("tall")).toBe(false);
    const { box, td, input } = placed(500);
    set(box, { clientHeight: 800 });
    placeTall(box);
    expect([td.classList.contains("tall"), input.style.top]).toEqual([false, ""]);
  });
  it("waits while the box is hidden", () => {
    const { box, td } = placed(500);
    set(box, { clientHeight: 0 });
    placeTall(box);
    expect(td.classList.contains("tall")).toBe(true);
  });
  it("is done as the box changes size", () => {
    const { box, td } = placed(500);
    td.classList.remove("tall");
    shown(box);
    expect(td.classList.contains("tall")).toBe(true);
  });
});
