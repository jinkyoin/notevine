// 선택 영역 서식 정리: 고른 줄의 마크다운 표 열을 맞추고, 목록 기호를 "-"로 통일한다.
// 코드 블록·수식·속성 안의 줄과, 고치면 뜻이 달라질 수 있는 표는 건드리지 않는다.

/** Quote marks and indentation in front of a line's own text. */
const PREFIX = /^(?:[ \t]*>)*[ \t]*/;
const RULE = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const BULLET = /^([-*+]|\d+[.)])([ \t]|$)/;
const split = (line) => {
  const prefix = PREFIX.exec(line)[0];
  return { prefix, body: line.slice(prefix.length), depth: prefix.replace(/[^>]/g, "").length };
};

/** Whether the line starts a list item: no rule (`* * *`), nor an empty bullet right below a paragraph, which is its text. */
function isItem(lines, i, body) {
  if (!BULLET.test(body) || RULE.test(body)) return false;
  if (body.replace(BULLET, "").trim()) return true;
  const above = i > 0 ? split(lines[i - 1]).body : "";
  return !above.trim() || BULLET.test(above);
}

/** For each line of a note, whether it is code, math or properties: text that is not ours to format. */
function guardedLines(lines) {
  const out = lines.map(() => false);
  let i = 0;
  if (/^\uFEFF?---[ \t]*$/.test(lines[0])) {
    const close = lines.findIndex((l, n) => n > 0 && /^(---|\.\.\.)[ \t]*$/.test(l));
    if (close > 0) for (; i <= close; i++) out[i] = true;
  }
  let fence = null;
  let inList = false;
  for (; i < lines.length; i++) {
    const { prefix, body } = split(lines[i]);
    if (fence) {
      out[i] = true;
      const m = /^(`{3,}|~{3,})[ \t]*$/.exec(body);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
      continue;
    }
    if (!body.trim()) continue;
    const open = /^(?:(?:[-*+]|\d+[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/.exec(body);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = open[1];
      continue;
    }
    if (body.startsWith("$$") && !/^\$\$.*\$\$\s*$/.test(body)) {
      const end = lines.findIndex((l, n) => n > i && /\$\$\s*$/.test(l));
      if (end > 0) {
        for (; i < end; i++) out[i] = true;
        out[i] = true;
        continue;
      }
    }
    const indent = prefix.slice(prefix.lastIndexOf(">") + 1).replace(/\t/g, "    ").length;
    // Four spaces in: code, unless it belongs to a list item above.
    if (indent >= 4 && !inList) out[i] = true;
    else if (isItem(lines, i, body)) inList = true;
    else if (!indent) inList = false;
  }
  return out;
}

// ---------- tables ----------

const graphemes = new Intl.Segmenter("ko", { granularity: "grapheme" });
const WIDE = /[\u1100-\u115F\u2E80-\u303E\u3041-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u{20000}-\u{3FFFD}]|\p{Emoji_Presentation}|\uFE0F/u;
/** Columns a text takes in a fixed-width font: Korean, Chinese, Japanese and emoji take two. */
function width(text) {
  let n = 0;
  for (const { segment } of graphemes.segment(text)) n += WIDE.test(segment) ? 2 : 1;
  return n;
}

/** The cells of a table line, split at each `|` that has no backslash before it. */
function cellsOf(body) {
  const cells = [];
  let cell = "";
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "\\" && i + 1 < body.length) cell += body[i] + body[++i];
    else if (body[i] === "|") cells.push(cell), (cell = "");
    else cell += body[i];
  }
  cells.push(cell);
  if (cells.length > 1 && !cells[0].trim()) cells.shift();
  if (cells.length > 1 && !cells[cells.length - 1].trim()) cells.pop();
  return cells.map((c) => c.trim());
}

const isDelimiter = (body) => body.includes("|") && cellsOf(body).every((c) => /^:?-+:?$/.test(c));
/** A line without a leading `|` that starts another block, which ends the table. */
const startsBlock = (body) => BULLET.test(body) || RULE.test(body) || /^(?:#{1,6}(?:\s|$)|>|<|```|~~~|\$\$)/.test(body);
/** `[[노트|이름]]` or `` `a|b` `` cut in two by its bar: spaces put around the bar would change it. */
const isCut = (cell) => (cell.match(/\[\[/g) || []).length !== (cell.match(/\]\]/g) || []).length || (cell.match(/`/g) || []).length % 2 === 1;

function pad(text, size, align) {
  const room = size - width(text);
  const left = align === "right" ? room : align === "center" ? Math.floor(room / 2) : 0;
  return " ".repeat(left) + text + " ".repeat(room - left);
}

function alignTable(lines) {
  const parts = lines.map(split);
  const rows = parts.map((p) => cellsOf(p.body));
  if (rows.some((r) => r.some(isCut))) return null;
  const columns = rows[0].length;
  const aligns = rows[1].map((c) => (/^:-+:$/.test(c) ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : ""));
  // Cells past the heading's stay as they are at the end of their row: the app does not show them, but they are the user's.
  const widths = aligns.map((_, c) => Math.max(3, ...rows.map((r, i) => (i === 1 ? 0 : width(r[c] ?? "")))));
  return rows.map((r, i) => {
    const cells =
      i === 1
        ? aligns.map((a, c) => (a === "center" ? `:${"-".repeat(widths[c] - 2)}:` : a === "right" ? `${"-".repeat(widths[c] - 1)}:` : a === "left" ? `:${"-".repeat(widths[c] - 1)}` : "-".repeat(widths[c])))
        : [...widths.map((w, c) => pad(r[c] ?? "", w, aligns[c])), ...r.slice(columns)];
    return `${parts[i].prefix}| ${cells.join(" | ")} |`;
  });
}

/** Aligns the tables among `lines[from..to)`. `done`: tables found, `kept`: those left alone. */
function alignTables(lines, from, to, guarded) {
  const out = lines.slice(from, to);
  let done = 0;
  let kept = 0;
  for (let i = from + 1; i < to; i++) {
    const [head, line] = [split(lines[i - 1]), split(lines[i])];
    if (guarded[i] || guarded[i - 1] || head.depth !== line.depth || !isDelimiter(line.body)) continue;
    if (!head.body.trim() || startsBlock(head.body) || cellsOf(head.body).length !== cellsOf(line.body).length) continue;
    let end = i + 1;
    for (; end < to && !guarded[end]; end++) {
      const row = split(lines[end]);
      if (!row.body.trim() || row.depth !== line.depth || startsBlock(row.body)) break;
    }
    const table = alignTable(lines.slice(i - 1, end));
    if (table) out.splice(i - 1 - from, table.length, ...table), done++;
    else kept++;
    i = end;
  }
  return { lines: out, done, kept };
}

// ---------- bullets ----------

/** Writes `*` and `+` bullets among `lines[from..to)` as `-`. */
function unifyBullets(lines, from, to, guarded) {
  let done = 0;
  const out = lines.slice(from, to).map((line, k) => {
    const i = from + k;
    if (guarded[i]) return line;
    const { prefix, body } = split(line);
    if (!/^[-*+]([ \t]|$)/.test(body) || RULE.test(body)) return line;
    const next = "-" + body.slice(1);
    // `* - -` would become a line across the page.
    if (RULE.test(next)) return line;
    // An empty `-` right below a paragraph would turn it into a heading.
    if (!isItem(lines, i, body)) return line;
    done++;
    return prefix + next;
  });
  return { lines: out, done, kept: 0 };
}

// ---------- the selection ----------

/** Every place `part` stands in `text`. */
function placesOf(text, part) {
  const out = [];
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) out.push(at);
  return out;
}

/**
 * Formats the selection. The API gives its text without its place, so it is looked up in the note, to know whether
 * whole lines are selected and whether they are code. When it stands in several places that differ, nothing is changed.
 */
async function formatSelection(format, { wholeEnd, none, same, finished }) {
  const say = (message, kind) => notevine.ui.toast(message, kind);
  const path = await notevine.notes.active();
  const selected = path ? await notevine.editor.selection() : "";
  if (!selected.trim()) return say("고칠 줄을 편집기에서 먼저 선택해 주세요", "error");
  const text = (await notevine.notes.read(path)).replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const guarded = guardedLines(lines);
  const results = placesOf(text, selected).map((at) => {
    const start = at ? text.lastIndexOf("\n", at - 1) + 1 : 0;
    const before = text.slice(start, at);
    const stop = at + selected.length;
    const after = text.slice(stop).split("\n", 1)[0];
    if (before.trim() || (wholeEnd && after.trim() && !selected.endsWith("\n"))) return null;
    const from = text.slice(0, start).split("\n").length - 1;
    const mine = text.slice(start, stop).split("\n");
    // The lines as selected (the last one may end early), in their place in the note.
    const all = [...lines.slice(0, from), ...mine, ...lines.slice(from + mine.length)];
    const r = format(all, from, from + mine.length, guarded);
    return { ...r, text: r.lines.join("\n").slice(before.length) };
  });
  if (!results.length) return say("선택한 글을 노트에서 찾지 못했습니다. 저장한 뒤 다시 해 주세요", "error");
  if (results.every((r) => !r)) return say("줄의 처음부터 끝까지 선택해 주세요", "error");
  if (results.some((r) => r?.text !== results[0]?.text)) return say("같은 글이 노트의 다른 곳에도 있어 어느 줄인지 알 수 없습니다. 앞뒤 줄까지 더 넓게 선택해 주세요", "error");
  const r = results[0];
  if (!r.done && !r.kept) return say(none, "error");
  const note = r.kept ? ` · 칸 안에 나뉜 링크나 코드가 있는 표 ${r.kept}개는 그대로 두었습니다` : "";
  if (r.text === selected) return say(same + note);
  // Selected something else meanwhile: that must not be overwritten.
  if ((await notevine.notes.active()) !== path || (await notevine.editor.selection()) !== selected) return say("그사이 선택이 바뀌어 고치지 않았습니다", "error");
  await notevine.editor.insert(r.text);
  return say(finished(r.done) + note);
}

const command = (id, name, format, words) => notevine.commands.add({ id, name, run: () => formatSelection(format, words) });

command("align-table", "표 열 맞춤", alignTables, {
  wholeEnd: true,
  none: "선택한 줄에 표가 없습니다. 제목 줄과 그 아래 구분 줄(|---|)까지 함께 선택해 주세요",
  same: "표 열이 이미 맞춰져 있습니다",
  finished: (n) => `표 ${n}개의 열을 맞췄습니다`,
});
command("unify-bullets", "목록 기호 통일 (-)", unifyBullets, {
  wholeEnd: false,
  none: "선택한 줄에 바꿀 목록이 없습니다",
  same: "목록 기호가 이미 '-'로 통일되어 있습니다",
  finished: () => "목록 기호를 '-'로 통일했습니다",
});
