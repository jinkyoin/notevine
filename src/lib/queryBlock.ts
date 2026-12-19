// 노트 안 조건 표(FR-PRP-07): ```query 블록 원문 ↔ 조건(QuerySpec) ↔ 색인 질의(TableQuery).
// 화면과 상관없는 규칙만 둔다. 형식은 사용자 매뉴얼의 "조건 표"와 설계 문서를 따른다.
import type { TableCond, TableCondOp, TableQuery } from "../api";
import { day, MODIFIED, TITLE } from "./folderTable";

/** The folder column (folderTable's TITLE and MODIFIED name the other two built-in columns). */
export const FOLDER = "\u0000folder";
/** Rows a table shows at most, and by default. */
export const MAX_LIMIT = 500;
export const DEFAULT_LIMIT = 100;

export type CondOp = TableCondOp;
export type Cond = { kind: "prop"; key: string; op: CondOp; value: string } | { kind: "tag"; tag: string } | { kind: "text"; text: string };
export type SortKey = { key: string; desc: boolean };
export interface QuerySpec {
  /** Folders (with subfolders); any of them. Empty: the whole note folder. */
  from: string[];
  /** All must hold. */
  where: Cond[];
  /** Column names as written: title, modified, folder or a property. */
  show: string[];
  sort: SortKey[];
  limit: number | null;
}

export const emptySpec = (): QuerySpec => ({ from: [], where: [], show: [], sort: [], limit: null });

/** Shown when the block has no `show:` / `sort:`. */
export const DEFAULT_SHOW = ["title", "modified"];
export const DEFAULT_SORT: SortKey[] = [{ key: "modified", desc: true }];

const LINE_KEYS: Record<string, keyof QuerySpec> = {
  from: "from",
  폴더: "from",
  where: "where",
  조건: "where",
  show: "show",
  columns: "show",
  열: "show",
  sort: "sort",
  정렬: "sort",
  limit: "limit",
  최대: "limit",
};

/** title / 제목 → "title", and so on; other names stay as written (a property). */
export function builtIn(name: string): "title" | "modified" | "folder" | null {
  const k = name.trim().normalize("NFC").toLowerCase();
  if (k === "title" || k === "제목") return "title";
  if (k === "modified" || k === "수정일") return "modified";
  if (k === "folder" || k === "폴더") return "folder";
  return null;
}

const OPS = ["!=", ">=", "<=", "=", ":", "~", ">", "<"] as const;
const OP_OF: Record<string, CondOp> = { "=": "eq", ":": "eq", "!=": "ne", "~": "contains", ">": "gt", ">=": "ge", "<": "lt", "<=": "le" };
const OP_TEXT: Record<CondOp, string> = { eq: "=", ne: "!=", contains: "~", gt: ">", ge: ">=", lt: "<", le: "<=", empty: "=", filled: "!=" };
const AND = new Set(["and", "그리고"]);
const OR = new Set(["or", "또는"]);

type Tok = { op: string } | { word: string; quoted: boolean; tag?: boolean };

/** A "…" string from s[i] (the opening quote) with \" and \\ escapes, and where it ends. */
function quotedAt(s: string, i: number): [string, number] {
  let v = "";
  i++;
  while (i < s.length && s[i] !== '"') {
    if (s[i] === "\\" && (s[i + 1] === '"' || s[i + 1] === "\\")) i++;
    v += s[i++];
  }
  return [v, i + 1]; // past the closing quote (or the end)
}

function tokenize(s: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '"') {
      const [v, end] = quotedAt(s, i);
      out.push({ word: v, quoted: true });
      i = end;
      continue;
    }
    // #"…": a tag with quotes, spaces or backslashes in it, written as a quoted word.
    if (c === "#" && s[i + 1] === '"') {
      const [v, end] = quotedAt(s, i + 1);
      out.push({ word: v, quoted: true, tag: true });
      i = end;
      continue;
    }
    const op = OPS.find((o) => s.startsWith(o, i));
    if (op) {
      out.push({ op });
      i += op.length;
      continue;
    }
    // A tag or web address runs to the next space; other words stop before an operator.
    const whole = c === "#" || /^https?:\/\//i.test(s.slice(i));
    let j = i;
    while (j < s.length && !/\s/.test(s[j]) && s[j] !== '"' && (whole || !OPS.some((o) => s.startsWith(o, j)))) j++;
    out.push({ word: s.slice(i, j), quoted: false });
    i = j;
  }
  return out;
}

/** The conditions of one `where:` line. */
export function parseWhere(line: string, warnings: string[] = []): Cond[] {
  const toks = tokenize(line);
  const out: Cond[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if ("op" in t) {
      warnings.push(`'${t.op}'`);
      continue;
    }
    const next = toks[i + 1];
    if (next && "op" in next) {
      const after = toks[i + 2];
      const hasValue = !!after && !("op" in after) && (after.quoted || !AND.has(after.word.toLowerCase()));
      const value = hasValue ? (after as { word: string }).word : "";
      i += hasValue ? 2 : 1;
      let op = OP_OF[next.op];
      if (!value) {
        if (op === "eq") op = "empty";
        else if (op === "ne") op = "filled";
        else {
          warnings.push(`${t.word} ${next.op}`);
          continue;
        }
      }
      out.push({ kind: "prop", key: t.word, op, value: op === "empty" || op === "filled" ? "" : value });
      continue;
    }
    const lower = t.word.toLowerCase();
    if (!t.quoted && AND.has(lower)) continue;
    if (!t.quoted && OR.has(lower)) {
      warnings.push(t.word);
      continue;
    }
    if (t.tag) {
      if (t.word) out.push({ kind: "tag", tag: t.word });
      else warnings.push('#""');
    } else if (!t.quoted && t.word.startsWith("#") && t.word.length > 1) out.push({ kind: "tag", tag: t.word.slice(1) });
    else if (t.word.trim()) out.push({ kind: "text", text: t.word });
  }
  return out;
}

/**
 * A comma list as written (from, show, sort, and the dialog's folder box): commas inside "…" don't
 * split, and \" and \\ inside quotes stand for " and \. Items come back as written (quotes kept),
 * trimmed; empty ones are dropped. Use `unquote` on an item (or on its name part, for sort).
 */
export function splitListRaw(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted && c === "\\" && (s[i + 1] === '"' || s[i + 1] === "\\")) {
      cur += c + s[++i];
      continue;
    }
    if (c === '"') quoted = !quoted;
    if (c === "," && !quoted) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/** `"a, \"b\""` → `a, "b"`; an unquoted item is only trimmed. Text after a closing quote is dropped. */
export function unquote(item: string): string {
  const x = item.trim();
  if (!x.startsWith('"')) return x;
  let v = "";
  for (let i = 1; i < x.length; i++) {
    if (x[i] === "\\" && (x[i + 1] === '"' || x[i + 1] === "\\")) v += x[++i];
    else if (x[i] === '"') break;
    else v += x[i];
  }
  return v;
}

/** The items of a comma list, unquoted. */
export const parseList = (s: string): string[] => splitListRaw(s).map(unquote).filter(Boolean);

const SORT_DIR = /^(.*?)\s+(asc|desc|오름차순|내림차순)$/i;

/** One list item as written: quoted when it holds a comma, quote, backslash, edge spaces or (`spaces`) any space. */
export function listItem(x: string, spaces = false): string {
  const plain = x !== "" && x === x.trim() && !/[,"\\]/.test(x) && !(spaces && /\s/.test(x));
  return plain ? x : `"${x.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Items written as a comma list that `parseList` reads back the same. */
export const listText = (xs: string[]): string => xs.map((x) => listItem(x)).join(", ");

export interface Parsed {
  spec: QuerySpec;
  /** Lines or words not understood (left out), to show above the table. */
  warnings: string[];
}

/** The body of a ```query block (without the fences). Never throws; unknown lines are reported. */
export function parseQueryBlock(body: string): Parsed {
  const spec = emptySpec();
  const warnings: string[] = [];
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("//")) continue;
    const m = /^([^:：]+?)\s*[:：]\s*(.*)$/.exec(line);
    const key = m && LINE_KEYS[m[1].trim().normalize("NFC").toLowerCase()];
    if (!m || !key) {
      warnings.push(line);
      continue;
    }
    const rest = m[2].trim();
    if (key === "from") spec.from.push(...parseList(rest).map((f) => f.replace(/^\/+|\/+$/g, "")).filter(Boolean));
    else if (key === "where") {
      const bad: string[] = [];
      spec.where.push(...parseWhere(rest, bad));
      if (bad.length) warnings.push(line);
    } else if (key === "show") spec.show.push(...parseList(rest));
    else if (key === "sort") {
      for (const part of splitListRaw(rest)) {
        const d = SORT_DIR.exec(part);
        const name = unquote(d ? d[1] : part);
        if (name) spec.sort.push({ key: name, desc: !!d && /^(desc|내림차순)$/i.test(d[2]) });
      }
    } else if (key === "limit") {
      const n = Number(rest);
      if (Number.isInteger(n) && n > 0) spec.limit = Math.min(n, MAX_LIMIT);
      else warnings.push(line);
    }
  }
  return { spec, warnings };
}

const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** A word as written in the block: quoted when it has spaces, quotes or could be read otherwise. */
function word(s: string): string {
  const plain = s !== "" && !/[\s"]/.test(s) && !OPS.some((o) => s.includes(o)) && !s.startsWith("#") && !AND.has(s.toLowerCase()) && !OR.has(s.toLowerCase());
  return plain ? s : quote(s);
}

/** A tag as written: #name, or #"…" when it has spaces, quotes or a backslash (read back the same). */
function tagText(tag: string): string {
  return !tag || /[\s"\\]/.test(tag) ? `#${quote(tag)}` : `#${tag}`;
}

export function condText(c: Cond): string {
  if (c.kind === "tag") return tagText(c.tag);
  // Through word() like every other value: a text "and", "or", "또는" must stay a word, not a connector.
  if (c.kind === "text") return word(c.text);
  if (c.op === "empty" || c.op === "filled") return `${word(c.key)} ${OP_TEXT[c.op]} ""`;
  return `${word(c.key)} ${OP_TEXT[c.op]} ${word(c.value)}`;
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/**
 * Whether the block text written for `spec` reads back as `spec` itself. The builder saves only
 * then: a value the text can't hold (a line break) must not turn into other conditions unseen.
 */
export function writesBack(spec: QuerySpec): boolean {
  if ([...spec.from, ...spec.show, ...spec.sort.map((s) => s.key)].some((x) => /[\r\n]/.test(x))) return false;
  const back = parseQueryBlock(serializeQueryBlock(spec));
  return !back.warnings.length && same(back.spec, spec);
}

/** The block body the app writes: English line names, one `where:` line, nothing for defaults. */
export function serializeQueryBlock(spec: QuerySpec): string {
  const lines: string[] = [];
  if (spec.from.length) lines.push(`from: ${listText(spec.from)}`);
  const where = spec.where.map(condText).filter(Boolean);
  if (where.length) lines.push(`where: ${where.join(" and ")}`);
  if (spec.show.length) lines.push(`show: ${listText(spec.show)}`);
  // A sort name with spaces is quoted too, so "x desc" as a name isn't read as a direction.
  if (spec.sort.length) lines.push(`sort: ${spec.sort.map((s) => `${listItem(s.key, true)} ${s.desc ? "desc" : "asc"}`).join(", ")}`);
  if (spec.limit !== null) lines.push(`limit: ${spec.limit}`);
  return lines.join("\n");
}

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** today, today-7, 오늘+3 → that day (local) as YYYY-MM-DD; anything else unchanged. */
export function resolveDate(value: string, today: Date): string {
  const m = /^(today|오늘)\s*(?:([+-])\s*(\d+)\s*d?)?$/i.exec(value.trim());
  if (!m) return value;
  const d = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  if (m[2]) d.setDate(d.getDate() + (m[2] === "-" ? -1 : 1) * Number(m[3]));
  return ymd(d);
}

/** Local midnight of a YYYY-MM-DD day, `plus` days later; null when not a date. */
function midnight(value: string, plus = 0): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + plus).getTime();
}

const keyOf = (name: string) => {
  const b = builtIn(name);
  return b === "title" ? TITLE : b === "modified" ? MODIFIED : b === "folder" ? FOLDER : name.trim();
};

/**
 * The index request for a spec. `today` resolves today±N; `templateFolder` is left out unless asked
 * for. Conditions the index can't answer (modified != day) come back as warnings.
 */
export function toRequest(spec: QuerySpec, opts: { today: Date; templateFolder?: string }): { query: TableQuery; warnings: string[] } {
  const warnings: string[] = [];
  const conds: TableCond[] = [];
  const text: string[] = [];
  const tags: string[] = [];
  for (const c of spec.where) {
    if (c.kind === "text") text.push(c.text);
    else if (c.kind === "tag") tags.push(c.tag);
    else if (builtIn(c.key) === "modified") {
      const v = resolveDate(c.value, opts.today);
      const day0 = midnight(v);
      const day1 = midnight(v, 1);
      const at = (op: CondOp, ms: number | null) => conds.push({ key: MODIFIED, op, value: String(ms) });
      if (day0 === null || day1 === null) warnings.push(condText(c));
      else if (c.op === "ge") at("ge", day0);
      else if (c.op === "gt") at("ge", day1);
      else if (c.op === "lt") at("lt", day0);
      else if (c.op === "le") at("lt", day1);
      else if (c.op === "eq") (at("ge", day0), at("lt", day1));
      else warnings.push(condText(c));
    } else conds.push({ key: keyOf(c.key), op: c.op, value: resolveDate(c.value, opts.today) });
  }
  const sort = (spec.sort.length ? spec.sort : DEFAULT_SORT).map((s) => ({ key: keyOf(s.key), desc: s.desc }));
  const exclude = opts.templateFolder?.trim() ? [opts.templateFolder.trim()] : [];
  return { query: { text, tags, folders: spec.from, exclude, conds, sort, limit: spec.limit ?? DEFAULT_LIMIT }, warnings };
}

export type QueryRow = { path: string; title: string; mtime: number; props: Record<string, string> };

/** A property's value, the key matched ignoring case and normalization like the index does. */
export function propValue(row: QueryRow, key: string): string {
  if (key in row.props) return row.props[key];
  const want = key.trim().normalize("NFC").toLowerCase();
  const k = Object.keys(row.props).find((p) => p.normalize("NFC").toLowerCase() === want);
  return k === undefined ? "" : row.props[k];
}

/** The text of one cell. */
export function cellText(row: QueryRow, column: string): string {
  const b = builtIn(column);
  if (b === "title") return row.title;
  if (b === "modified") return day(row.mtime);
  if (b === "folder") return row.path.includes("/") ? row.path.slice(0, row.path.lastIndexOf("/")) : "";
  return propValue(row, column);
}

/** The columns shown: the block's, or title and modified date. */
export const shownColumns = (spec: QuerySpec) => (spec.show.length ? spec.show : DEFAULT_SHOW);

/** The starter block put in by the format bar: the 20 notes changed last. */
export const QUERY_STARTER = "```query\nshow: title, modified\nsort: modified desc\nlimit: 20\n```";
