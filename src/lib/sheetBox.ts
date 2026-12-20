// SCR-04, FR-EDT-12: a sheet larger than its box (.sheet-box in App.css) scrolls inside it, with its
// heading and first column staying in place. The editor's grid and the read view both use this.

/** How far a sheet is scrolled in its box. */
export type SheetSpot = { left: number; top: number };

/** What stays in place may cover at most this much of the box; more would leave too little of the rest. */
const PIN_LIMIT = 0.5;

/** The headings and columns that stay: in the editor also the column letters and the row numbers. */
function pinned(box: HTMLElement) {
  const table = box.querySelector("table");
  const n = table?.classList.contains("cm-sheet-grid") ? 2 : 1;
  const rows = table ? [...table.rows].slice(0, n) : [];
  return { rows, cols: rows.length ? [...rows[rows.length - 1].cells].slice(0, n) : [] };
}

function measure(box: HTMLElement) {
  // All reading first: a read after a change would have the browser lay out a large sheet once more.
  const { clientWidth: w, clientHeight: h } = box;
  const { rows, cols } = pinned(box);
  // 1px: a table's width need not be a whole number.
  const x = box.scrollWidth > w + 1;
  const y = box.scrollHeight > h + 1;
  const heights = rows.map((r) => r.getBoundingClientRect().height);
  const widths = cols.map((c) => c.getBoundingClientRect().width);
  const sum = (a: number[]) => a.reduce((s, n) => s + n, 0);
  const head = y && sum(heights) <= h * PIN_LIMIT;
  const col = x && sum(widths) <= w * PIN_LIMIT;
  box.classList.toggle("scrolls", x || y);
  box.classList.toggle("pin-head", head);
  box.classList.toggle("pin-col", col);
  if (rows.length > 1) {
    // Rounded down: no gap for text to show through.
    const under = `${Math.floor(heights[0])}px`;
    const beside = `${Math.floor(widths[0])}px`;
    if (box.dataset.under !== under || box.dataset.beside !== beside) {
      Object.assign(box.dataset, { under, beside });
      placePinned(box);
    }
  }
  // The letters and numbers of the editor's grid stay also without the rest.
  const top = head ? sum(heights) : rows.length > 1 ? heights[0] : 0;
  const left = col ? sum(widths) : rows.length > 1 ? widths[0] : 0;
  box.style.scrollPadding = `${Math.ceil(top)}px 0 0 ${Math.ceil(left)}px`;
  placeTall(box);
}

/**
 * In the editor's grid, a merged cell higher than the room under the heading would have its text, in the middle,
 * out of sight. Its text stands at its top instead (.tall in App.css) and stays under the heading as the box scrolls.
 */
export function placeTall(box: HTMLElement) {
  const cells = [...box.querySelectorAll<HTMLElement>("td.cm-sheet-merged")];
  if (!cells.length || !box.clientHeight) return;
  const { scrollPaddingTop } = box.style;
  const room = box.clientHeight - (parseFloat(scrollPaddingTop) || 0);
  const tall = cells.map((td) => td.getBoundingClientRect().height > room); // all read before any change
  cells.forEach((td, i) => {
    td.classList.toggle("tall", tall[i]);
    (td.firstElementChild as HTMLElement).style.top = tall[i] ? scrollPaddingTop : "";
  });
}

/** In the editor's grid the heading stands under the letters, the first column beside the numbers. For new cells in `root`. */
export function placePinned(box: HTMLElement, root: HTMLElement = box) {
  const { under, beside } = box.dataset;
  if (!under || !beside) return;
  for (const cell of root.querySelectorAll<HTMLElement>(".sheet-title")) cell.style.top = under;
  for (const cell of root.querySelectorAll<HTMLElement>(".sheet-first")) cell.style.left = beside;
}

/** Keeps the pinned parts right as the box or its sheet changes size; scrolls to `spot`, then keeps it up to date. */
export function pinSheet(box: HTMLElement, spot: SheetSpot) {
  box.addEventListener(
    "scroll",
    () => {
      if (box.clientHeight) Object.assign(spot, { left: box.scrollLeft, top: box.scrollTop }); // not while hidden
    },
    { passive: true },
  );
  if (typeof ResizeObserver === "undefined") return; // jsdom
  let shown = false;
  // Runs before the first paint. Ends by itself: the observer goes with its elements.
  const watch = new ResizeObserver(() => {
    if (!box.clientHeight) {
      shown = false;
      return;
    }
    measure(box);
    if (!shown && (spot.left || spot.top)) box.scrollTo({ ...spot, behavior: "instant" });
    shown = true;
  });
  watch.observe(box);
  const table = box.querySelector("table");
  if (table) watch.observe(table);
}

/** The read view's sheets under `root`. `spots` keeps where each was while the note is drawn again. */
export function pinSheets(root: HTMLElement, spots = new Map<string, SheetSpot>()) {
  const count = new Map<string, number>();
  for (const box of root.querySelectorAll<HTMLElement>(".sheet-box")) {
    // Embedded notes are drawn later and apart: counted by themselves.
    const from = box.closest<HTMLElement>(".note-embed-body")?.dataset.from ?? "";
    const i = count.get(from) ?? 0;
    count.set(from, i + 1);
    const key = `${from}#${i}`;
    let spot = spots.get(key);
    if (!spot) spots.set(key, (spot = { left: 0, top: 0 }));
    pinSheet(box, spot);
  }
}

/** Scrolls `box` just enough to show `cell` whole, clear of the heading and column that stay in place. */
export function revealCell(box: HTMLElement, cell: HTMLElement) {
  const at = cell.getBoundingClientRect();
  const b = box.getBoundingClientRect();
  const { rows } = pinned(box);
  const tr = cell.closest("tr");
  const td = cell.closest("td");
  // A pinned cell is always in sight that way.
  if (!(box.classList.contains("pin-head") && tr && rows.includes(tr))) {
    const top = b.top + (parseFloat(box.style.scrollPaddingTop) || 0);
    const bottom = b.top + box.clientHeight;
    if (at.top < top) box.scrollTop -= top - at.top;
    else if (at.bottom > bottom) box.scrollTop += at.bottom - bottom;
  }
  // By its class: where a merged cell covers the first column, another cell comes first in the row.
  if (!(box.classList.contains("pin-col") && td?.classList.contains("sheet-first"))) {
    const left = b.left + (parseFloat(box.style.scrollPaddingLeft) || 0);
    const right = b.left + box.clientWidth;
    if (at.left < left) box.scrollLeft -= left - at.left;
    else if (at.right > right) box.scrollLeft += at.right - right;
  }
}
