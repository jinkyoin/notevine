// 노트 점검: 고른 폴더(하위 폴더 포함)의 노트에서 대상 노트가 없는 위키 링크, 빠진 필수 속성, 형식이 잘못된 날짜를 찾는다.
// 점검한 노트는 고치지 않는다. 볼 속성 이름은 "노트 점검 설정" 노트의 속성에 저장한다(플러그인에는 따로 저장할 곳이 없다).

const SETTINGS = "노트 점검 설정";
const REQUIRED_KEY = "필수 속성";
const DATES_KEY = "날짜 속성";
const DEFAULTS = { required: ["type"], dates: ["date", "created", "updated", "deadline", "due", "날짜", "작성일", "마감일"] };
/** Findings drawn at once; the rest after "더 보기". */
const PAGE = 200;
const byName = new Intl.Collator("ko", { numeric: true });

const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const baseOf = (path) => path.slice(path.lastIndexOf("/") + 1);
const titleOf = (path) => baseOf(path).replace(/\.md$/i, "");
const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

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

// ---------- the check ----------

const TASK = /^\s*(?:>\s*)*(?:[-*+]|\d+[.)]) \[[ xX]\]\s+(.*)$/;

/** What is wrong in a note: `{ what, value, line }` (1-based line; 0: none). */
function checkNote(text, to, { required, dates }) {
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  const { props, body } = frontmatter(lines);
  const found = [];
  for (const key of required) {
    const p = props.find((x) => x.key === key);
    if (!p || !p.values.length) found.push({ what: `필수 속성 "${key}"`, value: p ? "(빈 값)" : "(속성 없음)", line: p ? p.line + 1 : 0 });
  }
  for (const p of props) {
    if (!dates.includes(p.key)) continue;
    for (const v of p.values) if (!isDate(v)) found.push({ what: `잘못된 날짜 "${p.key}"`, value: v, line: p.line + 1 });
  }
  let fence = null;
  for (let i = body; i < lines.length; i++) {
    const line = lines[i];
    const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && !mark[2].trim() && mark[1][0] === fence[0] && mark[1].length >= fence.length) fence = null;
      continue;
    }
    if (mark && !(mark[1][0] === "`" && mark[2].includes("`"))) {
      fence = mark[1];
      continue;
    }
    for (const l of wikiLinks(line)) if (isMissing(l.target, to)) found.push({ what: "대상 노트가 없는 링크", value: l.text, line: i + 1 });
    // A task's due date, `📅 2026-11-12`: any other form is no due date to the app.
    const due = /📅\s*(\d\S*)/u.exec(TASK.exec(line)?.[1] ?? "");
    if (due && !isDate(due[1].slice(0, 10))) found.push({ what: "잘못된 할 일 날짜", value: `📅 ${due[1]}`, line: i + 1 });
  }
  return found;
}

/** Templates hold `{{date}}` and sample links: skipped unless the folder checked is inside one. */
const isTemplateFolder = (name) => /^[\d.\s_-]*(템플릿|templates?)$/i.test(name);

function notesIn(notes, folder) {
  const prefix = folder ? folder + "/" : "";
  return notes
    .map((n) => n.path)
    .filter((p) => p.startsWith(prefix) && titleOf(p) !== "_안내" && titleOf(p) !== SETTINGS)
    .filter((p) => !p.slice(prefix.length).split("/").slice(0, -1).some(isTemplateFolder))
    .sort(byName.compare);
}

const listNotes = async () => (await notevine.notes.list()).filter((n) => /\.md$/i.test(n.path));

// ---------- settings ----------

const splitNames = (s) => [...new Set(s.split(/[,，\n]/).map((x) => x.trim().normalize("NFC")).filter(Boolean))];
const settingsPath = (notes) => notes.map((n) => n.path).filter((p) => titleOf(p) === SETTINGS).sort((a, b) => a.split("/").length - b.split("/").length || byName.compare(a, b))[0];

/** The names saved in the settings note; the defaults for what it does not have. */
async function loadSettings(notes) {
  const path = settingsPath(notes);
  if (!path) return { ...DEFAULTS };
  const { props } = frontmatter((await notevine.notes.read(path)).split(/\r?\n/));
  const names = (key, fallback) => {
    const p = props.find((x) => x.key === key);
    return p ? splitNames(p.values.join(",")) : fallback;
  };
  return { required: names(REQUIRED_KEY, DEFAULTS.required), dates: names(DATES_KEY, DEFAULTS.dates) };
}

const yamlList = (names) => `[${names.map((n) => (/^[\p{L}_][\p{L}\p{N}_ -]*$/u.test(n) && !/^(true|false|null|yes|no|on|off)$/i.test(n) ? n : JSON.stringify(n))).join(", ")}]`;

/** Writes the two properties; whatever else the user has in the note stays. */
async function saveSettings(s) {
  const path = settingsPath(await listNotes());
  const wanted = [
    [REQUIRED_KEY, yamlList(s.required)],
    [DATES_KEY, yamlList(s.dates)],
  ];
  if (!path) {
    const props = wanted.map(([k, v]) => `${k}: ${v}`).join("\n");
    await notevine.notes.create("", SETTINGS, `---\n${props}\n---\n# ${SETTINGS}\n\n'노트 점검' 플러그인이 읽는 노트입니다. 위 속성을 직접 고쳐도 되고, 다른 폴더로 옮겨도 됩니다. 이름은 바꾸지 마세요.\n`);
    return;
  }
  const text = await notevine.notes.read(path);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const { props, body } = frontmatter(lines);
  if (!body) lines.unshift("---", ...wanted.map(([k, v]) => `${k}: ${v}`), "---");
  else {
    const at = (key) => props.find((p) => p.key === key);
    // From the bottom up, so the line numbers above stay right.
    for (const [k, v] of [...wanted].sort((a, b) => (at(b[0])?.line ?? body) - (at(a[0])?.line ?? body))) {
      const p = at(k);
      if (p) lines.splice(p.line, p.end - p.line, `${k}: ${v}`);
      else lines.splice(body - 1, 0, `${k}: ${v}`);
    }
  }
  const next = lines.join(eol);
  if (next !== text) await notevine.notes.write(path, next);
}

// ---------- panel ----------

let folder = "";
/** Goes up with each pick, so the panel is drawn again even when only its box was changed by hand. */
let turn = 0;
let settings = { ...DEFAULTS };
/** Names typed in the panel and not saved: used until saved or the plugin restarts. */
let draft = false;
let result = null;
let shown = PAGE;
/** The running check; a newer one stops it. */
let run = 0;

const folderLabel = (f) => f || "(노트 폴더 맨 위)";

function allFolders(notes) {
  const out = new Set();
  for (const n of notes) for (let f = parentOf(n.path); f && !out.has(f); f = parentOf(f)) out.add(f);
  return [...out].sort(byName.compare);
}

function resultHtml() {
  if (!result) return "";
  const count = result.found.reduce((n, f) => n + f.items.length, 0);
  let html = `<hr><p><b>${count ? `${count}건을 찾았습니다` : "문제를 찾지 못했습니다"}</b><br><small>폴더: ${escapeHtml(folderLabel(result.folder))}, 하위 폴더 포함 · 노트 ${result.checked}개 점검</small></p>`;
  if (result.unread.length) html += `<p>읽지 못해 점검하지 않은 노트 ${result.unread.length}개</p><ul>${result.unread.slice(0, 20).map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul>`;
  let left = shown;
  for (const f of result.found) {
    if (left <= 0) break;
    const items = f.items.slice(0, left);
    left -= items.length;
    html += `<p><b>${escapeHtml(f.path)}</b></p><ul>${items
      .map((i) => `<li>${escapeHtml(i.what)}: <b>${escapeHtml(i.value.length > 200 ? i.value.slice(0, 200) + "…" : i.value)}</b>${i.line ? ` <small>${i.line}번째 줄</small>` : ""}</li>`)
      .join("")}</ul>`;
  }
  if (count > shown) html += `<p><button data-action="more">더 보기 (${count - shown}건 남음)</button></p>`;
  return html;
}

async function render(status = "") {
  const folders = allFolders(await listNotes());
  // A folder without notes can be picked in the tree too.
  if (folder && !folders.includes(folder)) folders.push(folder), folders.sort(byName.compare);
  const option = (f) => `<option value="${escapeHtml(f)}"${f === folder ? " selected" : ""}>${escapeHtml(folderLabel(f))}</option>`;
  await notevine.panel.set(
    `<p><label>폴더 <select name="folder" data-arg="${turn}">${["", ...folders].map(option).join("")}</select></label></p>` +
      `<p><label>필수 속성 (쉼표로 구분)<br><input name="required" value="${escapeHtml(settings.required.join(", "))}" placeholder="예: type, status"></label></p>` +
      `<p><label>날짜 속성 (쉼표로 구분)<br><input name="dates" value="${escapeHtml(settings.dates.join(", "))}" placeholder="예: date, deadline"></label></p>` +
      `<p><button data-action="check">점검</button> <button data-action="save">속성 이름 저장</button></p>` +
      (status ? `<p>${escapeHtml(status)}</p>` : resultHtml()),
  );
}

async function check(target) {
  const mine = ++run;
  folder = target;
  const notes = await listNotes();
  if (!draft) settings = await loadSettings(notes);
  const { required, dates } = settings;
  const to = linkTargets(notes);
  const paths = notesIn(notes, target);
  const found = [];
  const unread = [];
  await render(`노트 ${paths.length}개를 점검하고 있습니다…`);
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
      const items = checkNote(text, to, { required, dates });
      if (items.length) found.push({ path, items });
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  if (mine !== run) return;
  const order = (a, b) => byName.compare(a, b);
  result = { folder: target, checked: paths.length - unread.length, found: found.sort((a, b) => order(a.path, b.path)), unread: unread.sort(order) };
  shown = PAGE;
  await render();
  const count = found.reduce((n, f) => n + f.items.length, 0);
  await notevine.ui.toast(count ? `노트 ${found.length}개에서 ${count}건을 찾았습니다. 오른쪽 패널에서 확인하세요` : `점검한 노트 ${result.checked}개에서 문제를 찾지 못했습니다`);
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

/** Takes over names typed in the panel. */
function takeTyped(values) {
  const typed = { required: splitNames(String(values.required ?? "")), dates: splitNames(String(values.dates ?? "")) };
  if (JSON.stringify(typed) === JSON.stringify({ required: settings.required, dates: settings.dates })) return;
  settings = typed;
  draft = true;
}

notevine.panel.show("노트 점검");
notevine.panel.onAction((action, _arg, values) =>
  guarded(async () => {
    takeTyped(values);
    if (action === "check") return check(String(values.folder ?? ""));
    folder = String(values.folder ?? folder);
    if (action === "more") {
      shown += PAGE;
      return render();
    }
    if (action === "save") {
      await saveSettings(settings);
      draft = false;
      await notevine.ui.toast(`"${SETTINGS}" 노트에 저장했습니다`);
      return render();
    }
  }),
);
// The panel is drawn again only when the folder changes: names being typed in it stay while notes are opened.
notevine.on("note-open", (path) => {
  if (!path || parentOf(path) === folder) return;
  folder = parentOf(path);
  return render();
});
notevine.on("folder-select", (path) => {
  folder = path;
  turn++;
  return render();
});
notevine.folderMenu.add({ id: "check", name: "이 폴더 노트 점검", run: (path) => guarded(() => check(path)) });
notevine.commands.add({ id: "check", name: "현재 폴더 점검", run: () => guarded(() => check(folder)) });
guarded(async () => {
  const open = await notevine.notes.active();
  if (open) folder = parentOf(open);
  settings = await loadSettings(await listNotes());
  await render();
});
