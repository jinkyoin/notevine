// LLMWiki 출처 점검: 정한 폴더(하위 폴더 포함)의 노트에 출처가 적혀 있는지, 그 출처가 실제로 이어지는지, 다시 검토할 때인지 본다.
// 어디에 출처를 적는지는 노트 폴더마다 다르므로 폴더와 규칙을 사용자가 정한다. 정하기 전에는 아무 노트도 점검하지 않는다.
// 위키와 원본은 고치지 않고 인터넷에도 접속하지 않는다. 설정은 "출처 점검 설정" 노트의 속성에 저장한다(플러그인에는 따로 저장할 곳이 없다).

const SETTINGS = "출처 점검 설정";
const KEYS = { folder: "점검 폴더", props: "출처 속성", sections: "출처 섹션", exclude: "뺄 이름", reviewed: "검토일 속성", days: "검토 주기(일)", updated: "출처 갱신일 속성" };
const EMPTY = { folder: "", props: [], sections: [], exclude: [], reviewed: "", days: "", updated: [] };
/** The folder setting for the whole note folder: "" is "not chosen yet". */
const ALL = "/";
/** Findings drawn at once; the rest after "더 보기". */
const PAGE = 200;
const byName = new Intl.Collator("ko", { numeric: true });

const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const baseOf = (path) => path.slice(path.lastIndexOf("/") + 1);
const titleOf = (path) => baseOf(path).replace(/\.md$/i, "");
const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// The part from "links" to "the check" is the same as in note-check/main.js (a plugin is one file, so it can't
// be shared): change both. sourceCheck.test.ts fails when they differ.

// ---------- links: the rules of the app's index (parse.rs, Index::resolve) ----------

const linkKey = (s) => s.normalize("NFC").trim().toLowerCase().replace(/\.md$/, "");
/** `[[견적서.xlsx]]` is an attachment, not a note (unless a note has it as another name). */
const looksLikeFile = (t) => /\.[a-z0-9]{1,8}$/i.test(t) && !/\.md$/i.test(t);
const normalizePath = (s) => s.replace(/\\/g, "/").split("/").filter((p) => p && p !== ".").join("/").normalize("NFC");

/** What links can point at: paths, file names and other names (`aliases`). */
function linkTargets(notes) {
  const paths = new Set();
  const names = new Set();
  const aliases = new Set();
  for (const n of notes) {
    paths.add(linkKey(n.path));
    names.add(linkKey(titleOf(n.path)));
    for (const a of n.aliases || []) aliases.add(linkKey(a));
  }
  return { paths, names, aliases };
}

function isMissing(target, to) {
  const key = linkKey(target);
  if (to.aliases.has(key)) return false;
  if (looksLikeFile(target)) return false;
  return key.includes("/") ? !to.paths.has(key) : !to.names.has(key);
}

function codeSpans(line) {
  const runs = [...line.matchAll(/`+/g)];
  const spans = [];
  for (let i = 0; i < runs.length; i++) {
    const j = runs.findIndex((r, k) => k > i && r[0].length === runs[i][0].length);
    if (j < 0) continue;
    spans.push([runs[i].index, runs[j].index + runs[j][0].length]);
    i = j;
  }
  return spans;
}

/** Index of the bracket closing one already open before `from`, or -1. */
function closing(line, from, end, open, close) {
  let depth = 0;
  for (let j = from; j < end; j++) {
    if (line[j] === "\\") j++;
    else if (line[j] === open) depth++;
    else if (line[j] === close && depth-- === 0) return j;
  }
  return -1;
}

/** The wiki links of a line outside code and HTML tags: `{ target, text }`. */
function wikiLinks(line) {
  if (!line.includes("[[")) return [];
  const out = [];
  const code = codeSpans(line);
  const overlapsCode = (a, b) => code.some(([s, e]) => s < b && e > a);
  const tag = /<(?:\/?[a-z][^>]*|![^>]*)>/iy;
  const scan = (start, end) => {
    for (let i = start; i < end; ) {
      const span = code.find(([s, e]) => s <= i && i < e);
      if (span) {
        i = span[1];
        continue;
      }
      const c = line[i];
      if (c === "<") {
        tag.lastIndex = i;
        const m = tag.exec(line);
        i = m && i + m[0].length <= end ? i + m[0].length : i + 1;
        continue;
      }
      const at = c === "!" && line[i + 1] === "[" ? i + 1 : i;
      if (line[at] !== "[") {
        i++;
        continue;
      }
      if (line[at + 1] === "[") {
        const close = line.indexOf("]]", at + 2);
        const inner = close < 0 || close + 2 > end ? null : line.slice(at + 2, close);
        if (inner === null || inner.includes("[[") || overlapsCode(i, close + 2)) {
          i++;
          continue;
        }
        const target = normalizePath(inner.split("|")[0].split("#")[0].trim());
        if (target) out.push({ target, text: line.slice(i, close + 2) });
        i = close + 2;
        continue;
      }
      // [text](address): the address is no wiki link, the text may hold one.
      const textEnd = closing(line, at + 1, end, "[", "]");
      const destEnd = textEnd >= 0 && line[textEnd + 1] === "(" ? closing(line, textEnd + 2, end, "(", ")") : -1;
      if (destEnd < 0 || overlapsCode(i, destEnd + 1)) {
        i++;
        continue;
      }
      scan(at + 1, textEnd);
      i = destEnd + 1;
    }
  };
  scan(0, line.length);
  return out;
}

// ---------- properties ----------

/** Cuts a YAML comment (` # …`) that is not inside quotes. */
function uncomment(s) {
  let quote = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = "";
    } else if ((c === '"' || c === "'") && /^$|[\s[,]/.test(s[i - 1] ?? "")) quote = c;
    else if (c === "#" && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i).trim();
  }
  return s.trim();
}

function unquote(s) {
  const t = s.trim();
  if (/^".*"$/s.test(t) && t.length > 1) {
    try {
      return JSON.parse(t);
    } catch {
      return t.slice(1, -1);
    }
  }
  if (/^'.*'$/s.test(t) && t.length > 1) return t.slice(1, -1).replace(/''/g, "'");
  return /^(~|null)$/i.test(t) ? "" : t;
}

/** The items of `[a, "b, c"]`. */
function flowItems(s) {
  const parts = s.replace(/^\[/, "").replace(/\]\s*$/, "").match(/\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,])+/g) || [];
  return parts.map(unquote).filter(Boolean);
}

function valuesOf(first, rest) {
  if (/^[|>][-+\d]*$/.test(first)) return [rest.map((l) => l.trim()).join("\n").trim()].filter(Boolean);
  const more = rest.map(uncomment).filter(Boolean);
  if (first.startsWith("[")) return flowItems([first, ...more].join(" "));
  if (!first && more[0] && /^-(\s|$)/.test(more[0])) return more.map((l) => unquote(l.replace(/^-\s*/, ""))).filter(Boolean);
  const v = unquote([first, ...more].join(" "));
  return v ? [v] : [];
}

/**
 * The note's top-level properties and where its body starts. Lines are 0-based; `end` is after the property's
 * last line. Only what a check needs of YAML: names, texts and lists.
 */
function frontmatter(lines) {
  const none = { props: [], body: 0 };
  if (lines[0]?.replace(/^\uFEFF/, "").trimEnd() !== "---") return none;
  const close = lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(l));
  if (close < 0) return none;
  const props = [];
  for (let i = 1; i < close; i++) {
    const line = lines[i];
    if (!line.trim() || line.startsWith("#")) continue;
    const m = /^(?:"([^"]*)"|'([^']*)'|([^\s-].*?|-\S.*?))\s*:(?:\s+(.*))?$/.exec(line);
    if (m) props.push({ key: (m[1] ?? m[2] ?? m[3]).trim().normalize("NFC"), first: uncomment(m[4] ?? ""), rest: [], line: i, end: i + 1 });
    else if (props.length && /^(\s|-(\s|$))/.test(line)) {
      const p = props[props.length - 1];
      p.rest.push(line);
      p.end = i + 1;
    }
  }
  return { props: props.map((p) => ({ key: p.key, line: p.line, end: p.end, values: valuesOf(p.first, p.rest) })), body: close + 1 };
}

/** `YYYY-MM-DD` of a real day, with a time after it or not: what the app reads as a date. */
function isDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d.*)?$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  return mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

// ---------- the check: what a source points at ----------

const fileKey = (s) => s.normalize("NFC").toLowerCase();
const add = (map, key, path) => void (map.has(key) ? map.get(key).push(path) : map.set(key, [path]));

/** Everything a source can point at, by path and by name. */
function targetsOf(notes, files) {
  const to = { notes: new Map(), names: new Map(), aliases: new Map(), files: new Map(), fileNames: new Map(), folders: new Set() };
  for (const n of notes) {
    to.notes.set(linkKey(n.path), n.path);
    add(to.names, linkKey(titleOf(n.path)), n.path);
    for (const a of new Set((n.aliases || []).map(linkKey))) add(to.aliases, a, n.path);
  }
  for (const f of files) {
    to.files.set(fileKey(f.path), f.path);
    add(to.fileNames, fileKey(baseOf(f.path)), f.path);
  }
  for (const { path } of [...notes, ...files]) for (let f = parentOf(path); f; f = parentOf(f)) to.folders.add(fileKey(f));
  return to;
}

/** `dest` from `folder`; null when it goes out of the note folder. */
function joinPath(folder, dest) {
  const parts = folder && !/^[\\/]/.test(dest) ? folder.split("/") : [];
  for (const seg of dest.split(/[\\/]/)) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(seg.normalize("NFC"));
  }
  return parts.join("/");
}

const OUTSIDE = /^(?:[a-z]:[\\/]|\\\\|file:)/i;
const pathIn = (to, path) => path && (to.files.get(fileKey(path)) ?? to.notes.get(linkKey(path)));
const oneOf = (paths) => (!paths ? null : paths.length === 1 ? { path: paths[0] } : { many: [...paths].sort((a, b) => a.split("/").length - b.split("/").length || a.length - b.length || byName.compare(a, b)) });

/** `[[target]]`, as the app opens it: a note's path or name, another name, then a file. */
function resolveWiki(target, from, to) {
  const key = linkKey(target);
  const note = key.includes("/") ? to.notes.get(key) : null;
  const found = note ? { path: note } : key.includes("/") ? null : oneOf(to.names.get(key)) ?? oneOf(to.aliases.get(key));
  if (found) return found;
  if (looksLikeFile(target)) {
    if (!target.includes("/")) return oneOf(to.fileNames.get(fileKey(target))) ?? { missing: true };
    const file = to.files.get(fileKey(target)) ?? to.files.get(fileKey(joinPath(parentOf(from), target) ?? ""));
    if (file) return { path: file };
  }
  return to.folders.has(fileKey(target)) ? { folder: true } : { missing: true };
}

/** The address of `[text](address)`: from the note's own folder, or from the top with a `/` in front. */
function resolveDest(dest, from, to) {
  if (/^#/.test(dest)) return { path: from };
  if (OUTSIDE.test(dest)) return { outside: true };
  if (/^[a-z][a-z0-9+.-]+:/i.test(dest)) return { web: true };
  let d = dest.replace(/#.*$/, "");
  try {
    d = decodeURIComponent(d);
  } catch {
    // As written.
  }
  const path = joinPath(parentOf(from), d);
  const found = pathIn(to, path);
  if (found) return { path: found };
  if (path && to.folders.has(fileKey(path))) return { folder: true };
  // A common slip: the path from the top of the note folder. The app does not open it.
  const top = pathIn(to, joinPath("", d));
  return { missing: true, hint: top ? `노트 위치에서는 없음. 노트 폴더 맨 위에서는 있음: ${top}` : "" };
}

/** A source written without a link: a path is followed, anything else can't be told apart from plain words. */
function resolvePlain(written, from, to) {
  const text = written.trim().replace(/^`+([^`]+)`+$/, "$1");
  if (OUTSIDE.test(text)) return { outside: true };
  const isPath = /\.[a-z][a-z0-9]{0,7}$/i.test(text);
  if (isPath) {
    const found = pathIn(to, joinPath("", text)) ?? pathIn(to, joinPath(parentOf(from), text));
    if (found) return { path: found };
    if (/[\\/]/.test(text)) return { missing: true };
    const named = oneOf(to.fileNames.get(fileKey(text))) ?? (/\.md$/i.test(text) ? oneOf(to.names.get(linkKey(text))) : null);
    if (named) return named;
    if (!/\s/.test(text)) return { missing: true };
  }
  const same = to.names.get(linkKey(text)) ?? to.aliases.get(linkKey(text));
  return { plain: true, hint: same ? `같은 이름의 노트: ${same.join(", ")}` : "" };
}

const MD_LINK = /!?\[(?:[^[\]\\]|\\.|\[[^\]]*\])*\]\((<[^>]*>|(?:[^()]|\([^()]*\))+?)(?:\s+(?:"[^"]*"|'[^']*'))?\)/g;
const WEB = /\b(?:https?|ftp):\/\/[^\s<>"'\])]+|\bdoi:\s*10\.\d{4,}\/\S+|\b10\.\d{4,}\/\S+/gi;

/** The links and addresses in a text, each `{ text, to }`, and what is left of it. */
function refsIn(text, from, to) {
  const refs = [];
  let rest = text;
  for (const l of wikiLinks(text)) {
    refs.push({ text: l.text, to: resolveWiki(l.target, from, to) });
    rest = rest.replace(l.text, " ");
  }
  // Same length, so a link in code is not read as one.
  let plain = rest;
  for (const [a, b] of codeSpans(rest)) plain = plain.slice(0, a) + " ".repeat(b - a) + plain.slice(b);
  plain = plain.replace(MD_LINK, (all, dest) => {
    refs.push({ text: all, to: resolveDest(dest.trim().replace(/^<(.*)>$/, "$1"), from, to) });
    return " ";
  });
  plain = plain.replace(WEB, (all) => {
    refs.push({ text: all, to: { web: true } });
    return " ";
  });
  return { refs, rest: plain.trim() };
}

// ---------- the check: where sources are written ----------

/** A property's values. `source: [[노트]]` without quotes is a list in a list to YAML, but the link is what was meant. */
function sourceValues(lines, p) {
  const raw = lines.slice(p.line, p.end).join(" ").replace(/^[^:]*:/, "").trim();
  if (!/^\[{2,3}/.test(raw) || /["']/.test(raw)) return p.values;
  const quoted = raw.replace(/\[\[([^[\]]+)\]\]/g, (l) => JSON.stringify(l));
  return flowItems(quoted.startsWith("[") ? quoted : `[${quoted}]`);
}

/** "## 📚 5. 출처:" and "출처" are the same section. */
const headingKey = (s) => s.normalize("NFC").toLowerCase().replace(/^[^\p{L}]+|[^\p{L}\p{N})]+$/gu, "");

/** The lines under the headings named in the settings, up to the next heading as high: `{ text, line }`, without code and comments. */
function sectionLines(lines, body, names) {
  const wanted = new Set(names.map(headingKey));
  const out = [];
  let level = 0;
  let found = false;
  let fence = null;
  let comment = false;
  for (let i = body; i < lines.length; i++) {
    let line = lines[i];
    const mark = /^\s*(?:>\s*)*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && !mark[2].trim() && mark[1][0] === fence[0] && mark[1].length >= fence.length) fence = null;
      continue;
    }
    if (comment) {
      const end = line.indexOf("-->");
      if (end < 0) continue;
      comment = false;
      line = line.slice(end + 3);
    }
    if (mark && !(mark[1][0] === "`" && mark[2].includes("`"))) {
      fence = mark[1];
      continue;
    }
    line = line.replace(/<!--.*?-->/g, "");
    const start = line.indexOf("<!--");
    if (start >= 0) {
      comment = true;
      line = line.slice(0, start);
    }
    const head = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (head) {
      if (level && head[1].length <= level) level = 0;
      if (!level && wanted.has(headingKey(head[2]))) {
        level = head[1].length;
        found = true;
      }
      continue;
    }
    if (level && line.trim()) out.push({ text: line, line: i + 1 });
  }
  return { found, lines: out };
}

const ITEM = /^(\s*)(?:>\s*)*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/;

/** The sources of a note: `{ text, line, to }`, and whether the places for them are there. */
function sourcesOf(lines, props, body, from, to, s) {
  const out = [];
  let place = false;
  for (const p of props) {
    if (!s.props.includes(p.key)) continue;
    place = true;
    for (const v of sourceValues(lines, p)) {
      const { refs, rest } = refsIn(v, from, to);
      if (refs.length) out.push(...refs.map((r) => ({ ...r, line: p.line + 1 })));
      else if (rest || v.trim()) out.push({ text: v, line: p.line + 1, to: resolvePlain(v, from, to) });
    }
  }
  const section = sectionLines(lines, body, s.sections);
  const words = [];
  let linked = Infinity;
  const inSection = [];
  for (const l of section.lines) {
    const { refs } = refsIn(l.text, from, to);
    const item = ITEM.exec(l.text);
    const indent = item ? item[1].length : 0;
    if (item && indent <= linked) linked = Infinity;
    inSection.push(...refs.map((r) => ({ ...r, line: l.line })));
    if (refs.length) linked = item ? indent : linked;
    // What is written below a linked item is about that source.
    else if (indent <= linked || linked === Infinity) words.push({ item: !!item, text: l.text.replace(ITEM, "").trim(), line: l.line });
  }
  // An item without a link is a source of its own; other words only when nothing in the section is linked.
  for (const w of words) {
    if (!w.text || /^[\s|:>-]*$/.test(w.text) || (!w.item && inSection.length)) continue;
    inSection.push({ text: w.text, line: w.line, to: resolvePlain(w.text, from, to) });
  }
  return { sources: [...out, ...inSection.sort((a, b) => a.line - b.line)], place: place || section.found };
}

// ---------- the check: dates ----------

/** The day a date falls on, counted from 1970; null when it is no date. */
const dayOf = (s) => (isDate(s) ? Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 864e5 : null);
const today = () => {
  const d = new Date();
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 864e5;
};
const dateText = (day) => new Date(day * 864e5).toISOString().slice(0, 10);

/** The latest day in the named properties of a note, or null. */
function latest(text, names) {
  const days = frontmatter(text.split(/\r?\n/))
    .props.filter((p) => names.includes(p.key))
    .flatMap((p) => p.values.map(dayOf))
    .filter((d) => d !== null);
  return days.length ? Math.max(...days) : null;
}

const KINDS = ["출처 없음", "끊긴 참조", "확인 필요", "검토일", "검토 기한 지남", "재검토 필요"];

/**
 * What is wrong in a note: `{ kind, what, value, line }` (1-based line; 0: none). `updatedOf(path)` gives the day a source
 * note says it was last changed, or null; `count` gathers what can't be judged.
 */
async function checkSources(text, from, to, s, updatedOf, count) {
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  const { props, body } = frontmatter(lines);
  const found = [];
  const { sources, place } = sourcesOf(lines, props, body, from, to, s);
  if (!sources.length) found.push({ kind: "출처 없음", what: "출처 없음", value: place ? "(적는 자리는 있지만 비어 있음)" : "(출처 속성·섹션 없음)", line: 0 });
  const paths = new Map();
  for (const { text: value, line, to: t } of sources) {
    const unsure = (what) => found.push({ kind: "확인 필요", what, value, line });
    if (t.missing) found.push({ kind: "끊긴 참조", what: `끊긴 참조${t.hint ? ` (${t.hint})` : ""}`, value, line });
    else if (t.many) unsure(`이름이 같은 것이 ${t.many.length}개 (${t.many.slice(0, 5).join(", ")}${t.many.length > 5 ? " …" : ""})`);
    else if (t.folder) unsure("파일이 아니라 폴더를 가리킴");
    else if (t.outside) unsure("노트 폴더 밖의 파일이라 있는지 확인할 수 없음");
    else if (t.plain) unsure(`링크나 주소가 아닌 글${t.hint ? ` (${t.hint})` : ""}`);
    else if (t.path === from) unsure("이 노트 자신을 가리킴");
    else if (t.path) paths.set(t.path, { value, line });
    if (t.web) count.web++;
  }
  if (!s.reviewed) return found;

  const p = props.find((x) => x.key === s.reviewed);
  const value = p?.values[0];
  const day = value === undefined ? null : dayOf(value);
  if (value === undefined) found.push({ kind: "검토일", what: `검토일 "${s.reviewed}" 없음`, value: p ? "(빈 값)" : "(속성 없음)", line: p ? p.line + 1 : 0 });
  else if (day === null) found.push({ kind: "검토일", what: `잘못된 검토일 "${s.reviewed}"`, value, line: p.line + 1 });
  else if (day > today()) found.push({ kind: "검토일", what: `검토일 "${s.reviewed}"이 오늘보다 뒤`, value, line: p.line + 1 });
  if (day === null) return found;
  const late = s.days ? today() - day - Number(s.days) : 0;
  if (late > 0) found.push({ kind: "검토 기한 지남", what: `검토 기한이 ${late}일 지남`, value, line: p.line + 1 });
  if (!s.updated.length) return found;
  for (const [path, at] of paths) {
    const changed = /\.md$/i.test(path) ? await updatedOf(path) : null;
    if (changed === null) count.undated.add(path);
    else if (changed > day) found.push({ kind: "재검토 필요", what: `검토(${dateText(day)}) 뒤 출처가 바뀜(${dateText(changed)})`, value: at.value, line: at.line });
  }
  return found;
}

/** Templates hold sample sources: skipped unless the folder checked is inside one. */
const isTemplateFolder = (name) => /^[\d.\s_-]*(템플릿|templates?)$/i.test(name);

function notesIn(notes, folder, exclude) {
  const prefix = folder === ALL ? "" : folder + "/";
  const out = new Set(exclude.map(linkKey));
  return notes
    .map((n) => n.path)
    .filter((p) => p.startsWith(prefix) && !["_안내", SETTINGS, "노트 점검 설정"].includes(titleOf(p)) && !out.has(linkKey(titleOf(p))))
    .filter((p) => !p.slice(prefix.length).split("/").slice(0, -1).some((f) => isTemplateFolder(f) || out.has(linkKey(f))))
    .sort(byName.compare);
}

const listNotes = async () => (await notevine.notes.list()).filter((n) => /\.md$/i.test(n.path));

// ---------- settings ----------

const splitNames = (s) => [...new Set(s.split(/[,，\n]/).map((x) => x.trim().normalize("NFC")).filter(Boolean))];
const settingsPath = (notes) => notes.map((n) => n.path).filter((p) => titleOf(p) === SETTINGS).sort((a, b) => a.split("/").length - b.split("/").length || byName.compare(a, b))[0];

/** What must be set before a check, in words; empty when it can run. */
function unset(s) {
  const out = [];
  if (!s.folder) out.push("점검할 폴더를 고르세요.");
  if (!s.props.length && !s.sections.length) out.push("출처를 적는 곳을 정하세요. 속성 이름(예: source)이나 본문 섹션 제목(예: 출처) 가운데 하나만 적어도 됩니다.");
  if (s.days && !/^[1-9]\d{0,4}$/.test(s.days)) out.push("검토 주기는 1 이상의 숫자(일)로 적으세요.");
  if (!s.reviewed && (s.days || s.updated.length)) out.push("검토 주기나 출처 갱신일을 쓰려면 검토일 속성도 적으세요.");
  return out;
}

/** The settings note's properties; nothing is assumed for what it does not have. */
async function loadSettings(notes) {
  const path = settingsPath(notes);
  if (!path) return { ...EMPTY };
  const { props } = frontmatter((await notevine.notes.read(path)).split(/\r?\n/));
  const text = (key) => (props.find((x) => x.key === key)?.values ?? []).join(",").trim().normalize("NFC");
  return {
    folder: text(KEYS.folder) === ALL ? ALL : normalizePath(text(KEYS.folder)),
    props: splitNames(text(KEYS.props)),
    sections: splitNames(text(KEYS.sections)),
    exclude: splitNames(text(KEYS.exclude)),
    reviewed: text(KEYS.reviewed),
    days: text(KEYS.days),
    updated: splitNames(text(KEYS.updated)),
  };
}

const yaml = (v) => (Array.isArray(v) ? `[${v.map(yaml).join(", ")}]` : /^[\p{L}_][\p{L}\p{N}_ -]*$/u.test(v) && !/^(true|false|null|yes|no|on|off)$/i.test(v) ? v : /^[1-9]\d*$/.test(v) ? v : JSON.stringify(v));

/** Writes the settings' properties; whatever else the user has in the note stays. */
async function saveSettings(s) {
  const path = settingsPath(await listNotes());
  const wanted = Object.entries(KEYS).map(([k, key]) => [key, yaml(s[k])]);
  if (!path) {
    const props = wanted.map(([k, v]) => `${k}: ${v}`).join("\n");
    // `type`: so "노트 점검", which asks for it, has nothing to say about this note.
    await notevine.notes.create("", SETTINGS, `---\ntype: 설정\n${props}\n---\n# ${SETTINGS}\n\n'LLMWiki 출처 점검' 플러그인이 읽는 노트입니다. 위 속성을 직접 고쳐도 되고, 다른 폴더로 옮겨도 됩니다. 이름은 바꾸지 마세요.\n`);
    return;
  }
  const text = await notevine.notes.read(path);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const { props, body } = frontmatter(lines);
  if (!body) lines.unshift("---", ...wanted.map(([k, v]) => `${k}: ${v}`), "---");
  else {
    const missing = [];
    const places = wanted.map(([k, v]) => ({ p: props.find((p) => p.key === k), text: `${k}: ${v}` }));
    for (const w of places) if (!w.p) missing.push(w.text);
    lines.splice(body - 1, 0, ...missing);
    // From the bottom up, so the line numbers above stay right.
    for (const { p, text: line } of places.filter((w) => w.p).sort((a, b) => b.p.line - a.p.line)) lines.splice(p.line, p.end - p.line, line);
  }
  const next = lines.join(eol);
  if (next !== text) await notevine.notes.write(path, next);
}

// ---------- panel ----------

let settings = { ...EMPTY };
/** Settings typed in the panel and not saved: used until saved or the plugin restarts. */
let draft = false;
/** The folder was picked in the file tree or the panel: it goes before the saved one until saved or the plugin restarts. */
let picked = false;
let result = null;
/** The kind of finding shown; "" for all. */
let kind = "";
let shown = PAGE;
/** The running check; a newer one stops it. */
let run = 0;

const folderLabel = (f) => (f === ALL ? "(노트 폴더 전체)" : f || "(고르지 않음)");

function allFolders(notes) {
  const out = new Set();
  for (const n of notes) for (let f = parentOf(n.path); f && !out.has(f); f = parentOf(f)) out.add(f);
  return [...out];
}

function guideHtml(missing) {
  return `<hr><p><b>설정이 필요합니다</b></p><ul>${missing.map((m) => `<li>${escapeHtml(m)}</li>`).join("")}</ul><p><small>정하기 전에는 어떤 노트도 점검하지 않습니다. 폴더나 노트를 저절로 만들지도 않습니다.</small></p>`;
}

function resultHtml() {
  const missing = unset(settings);
  if (missing.length) return guideHtml(missing);
  if (!result) return "";
  const all = result.found.flatMap((f) => f.items);
  let html = `<hr><p><b>${all.length ? `${all.length}건을 찾았습니다` : result.checked ? "문제를 찾지 못했습니다" : "점검한 노트가 없습니다"}</b><br><small>폴더: ${escapeHtml(folderLabel(result.folder))}, 하위 폴더 포함 · 노트 ${result.checked}개 점검</small></p>`;
  if (!result.checked && !result.unread.length) html += `<p>이 폴더에 점검할 노트가 없습니다. 폴더 이름이 바뀌었으면 다시 고르세요.</p>`;
  if (result.unread.length) html += `<p>읽지 못해 점검하지 않은 노트 ${result.unread.length}개</p><ul>${result.unread.slice(0, 20).map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul>`;
  if (all.length) {
    const button = (value, label, count) => `<button data-action="kind" data-arg="${value}"${count ? "" : " disabled"}>${value === kind ? `<b>✓ ${label} ${count}</b>` : `${label} ${count}`}</button>`;
    html += `<p>${[button("", "전체", all.length), ...KINDS.map((k) => button(k, k, all.filter((i) => i.kind === k).length))].join(" ")}</p>`;
  }
  let left = shown;
  let total = 0;
  for (const f of result.found) {
    const picked = f.items.filter((i) => !kind || i.kind === kind);
    total += picked.length;
    const items = picked.slice(0, Math.max(0, left));
    left -= items.length;
    if (!items.length) continue;
    html += `<p><b>${escapeHtml(f.path)}</b></p><ul>${items
      .map((i) => `<li>${escapeHtml(i.what)}: <b>${escapeHtml(i.value.length > 200 ? i.value.slice(0, 200) + "…" : i.value)}</b>${i.line ? ` <small>${i.line}번째 줄</small>` : ""}</li>`)
      .join("")}</ul>`;
  }
  if (total > shown) html += `<p><button data-action="more">더 보기 (${total - shown}건 남음)</button></p>`;
  if (result.web) html += `<p><small>웹 주소 ${result.web}개는 열어 보지 않았습니다.</small></p>`;
  if (result.undated.length)
    html += `<p><small>갱신일을 알 수 없어 재검토가 필요한지 판단하지 못한 출처 ${result.undated.length}개: ${escapeHtml(result.undated.slice(0, 10).join(", "))}${result.undated.length > 10 ? " …" : ""}</small></p>`;
  return html;
}

async function render(status = "") {
  const folders = allFolders(await listNotes());
  // A folder set before may be gone by now: it is still what is set.
  if (settings.folder && settings.folder !== ALL && !folders.includes(settings.folder)) folders.push(settings.folder);
  folders.sort(byName.compare);
  const option = (f) => `<option value="${escapeHtml(f)}"${f === settings.folder ? " selected" : ""}>${escapeHtml(folderLabel(f))}</option>`;
  const field = (name, label, value, example) => `<p><label>${label}<br><input name="${name}" value="${escapeHtml(value)}" placeholder="예: ${example}"></label></p>`;
  await notevine.panel.set(
    `<p><label>점검할 폴더 <select name="folder" data-folder="1">${["", ALL, ...folders].map(option).join("")}</select></label></p>` +
      field("props", "출처를 적는 속성 (쉼표로 구분)", settings.props.join(", "), "source, 출처") +
      field("sections", "출처를 적는 본문 섹션 제목 (쉼표로 구분)", settings.sections.join(", "), "출처, 참고 자료") +
      field("exclude", "뺄 노트·폴더 이름 (선택)", settings.exclude.join(", "), "index, log, raw") +
      field("reviewed", "검토일 속성 (선택)", settings.reviewed, "reviewed") +
      field("days", "검토 주기, 일 (선택)", settings.days, "90") +
      field("updated", "출처 노트의 갱신일 속성 (선택)", settings.updated.join(", "), "updated") +
      `<p><button data-action="check">점검</button> <button data-action="save">설정 저장</button></p>` +
      (status ? `<p>${escapeHtml(status)}</p>` : resultHtml()),
  );
}

function pickFolder(path) {
  if (path === settings.folder) return;
  settings = { ...settings, folder: path };
  picked = true;
}

/** Checks the folder picked, or `target` with the same rules. */
async function check(target) {
  const mine = ++run;
  const notes = await listNotes();
  if (target) pickFolder(target);
  if (!draft) {
    const saved = await loadSettings(notes);
    settings = picked ? { ...saved, folder: settings.folder } : saved;
  }
  if (unset(settings).length) {
    result = null;
    await render();
    return notevine.ui.toast("먼저 오른쪽 패널에서 점검할 폴더와 출처를 적는 곳을 정하세요");
  }
  const s = settings;
  const paths = notesIn(notes, s.folder, s.exclude);
  await render(`노트 ${paths.length}개를 점검하고 있습니다…`);
  const to = targetsOf(notes, await notevine.files.list());
  const days = new Map();
  const updatedOf = (path) => {
    // A source that can't be read has no date to go by.
    if (!days.has(path)) days.set(path, notevine.notes.read(path).then((t) => latest(t, s.updated), () => null));
    return days.get(path);
  };
  const count = { web: 0, undated: new Set() };
  const found = [];
  const unread = [];
  let next = 0;
  const worker = async () => {
    while (next < paths.length && mine === run) {
      const path = paths[next++];
      let text;
      try {
        text = await notevine.notes.read(path);
      } catch {
        unread.push(path);
        continue;
      }
      const items = await checkSources(text, path, to, s, updatedOf, count);
      if (items.length) found.push({ path, items });
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  if (mine !== run) return;
  const order = byName.compare;
  result = { folder: s.folder, checked: paths.length - unread.length, found: found.sort((a, b) => order(a.path, b.path)), unread: unread.sort(order), web: count.web, undated: [...count.undated].sort(order) };
  kind = "";
  shown = PAGE;
  await render();
  const total = found.reduce((n, f) => n + f.items.length, 0);
  await notevine.ui.toast(
    total ? `노트 ${found.length}개에서 ${total}건을 찾았습니다. 오른쪽 패널에서 확인하세요` : result.checked ? `점검한 노트 ${result.checked}개에서 문제를 찾지 못했습니다` : "점검한 노트가 없습니다",
  );
}

/** Runs `work`; when it fails, says why and takes the "점검하고 있습니다" line away. */
async function guarded(work) {
  try {
    await work();
  } catch (e) {
    await notevine.ui.toast(e.message, "error");
    await render();
  }
}

/** Takes over settings typed in the panel. What was found with others no longer holds. */
function takeTyped(values) {
  const names = (k) => splitNames(String(values[k] ?? ""));
  const word = (k) => String(values[k] ?? "").trim().normalize("NFC");
  const typed = { folder: String(values.folder ?? ""), props: names("props"), sections: names("sections"), exclude: names("exclude"), reviewed: word("reviewed"), days: word("days"), updated: names("updated") };
  // Another folder alone leaves the rules, and what was found, as they are: the result says which folder it is of.
  pickFolder(typed.folder);
  if (JSON.stringify(typed) === JSON.stringify(settings)) return;
  settings = typed;
  draft = true;
  result = null;
}

notevine.panel.show("LLMWiki 출처 점검");
notevine.panel.onAction((action, arg, values) =>
  guarded(async () => {
    takeTyped(values);
    if (action === "check") return check();
    if (action === "kind") {
      kind = arg ?? "";
      shown = PAGE;
    }
    if (action === "more") shown += PAGE;
    if (action === "save") {
      await saveSettings(settings);
      draft = false;
      picked = false;
      await notevine.ui.toast(`"${SETTINGS}" 노트에 저장했습니다`);
    }
    return render();
  }),
);
// The app changes the box itself (data-folder), so what is typed in the panel stays.
notevine.on("folder-select", pickFolder);
notevine.folderMenu.add({ id: "check", name: "이 폴더 출처 점검", run: (path) => guarded(() => check(path)) });
notevine.commands.add({ id: "check", name: "고른 폴더 출처 점검", run: () => guarded(() => check()) });
guarded(async () => {
  settings = await loadSettings(await listNotes());
  await render();
});
