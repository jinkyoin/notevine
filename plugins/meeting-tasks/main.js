// 회의록 후속 작업: 열린 회의록의 결정 사항과 후속 작업을 추려 미리 보여 주고, 확인하면 작업마다 노트를 만든다.
// 제목·목록·표·체크박스의 모양만 보고 추린다(AI 없음). 회의록은 고치지 않는다.

const byName = new Intl.Collator("ko", { numeric: true });
const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const baseOf = (path) => path.slice(path.lastIndexOf("/") + 1);
const titleOf = (path) => baseOf(path).replace(/\.md$/i, "");
const nameKey = (s) => s.normalize("NFC").toLowerCase();
const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// ---------- dates and people ----------

const two = (n) => String(n).padStart(2, "0");
const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};
const DATE = /(?:(\d{4})\s*[-./년]\s*)?(\d{1,2})\s*[-./월]\s*(\d{1,2})(?!\d)\s*일?/;

/** The first date in `s` as `{ iso, text }`; one without a year is the one nearest after the meeting (`base`). */
function dateIn(s, base) {
  const m = DATE.exec(s);
  if (!m) return null;
  const make = (y) => {
    const [mo, d] = [+m[2], +m[3]];
    return mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate() ? `${y}-${two(mo)}-${two(d)}` : null;
  };
  if (m[1]) return make(+m[1]) && { iso: make(+m[1]), text: m[0] };
  const year = +base.slice(0, 4);
  const iso = make(year);
  // "1월 5일" said in December is next year's; a day shortly before the meeting is left in its year.
  const late = iso && Date.parse(base) - Date.parse(iso) > 180 * 86400000;
  const found = iso && !late ? iso : make(year + 1);
  return found && { iso: found, text: m[0] };
}

const WHO = "(?:담당자?|책임자|owner|assignee)";
const DUE = "(?:완료\\s*예정일|마감일?|기한|완료일|납기|due)";
const LABELED_WHO = new RegExp(`${WHO}\\s*[:：]\\s*(.+?)(?=\\s*(?:[,/|;()]|${DUE}\\s*[:：]|📅|$))((?:\\s*,\\s*[가-힣]{2,4}(?=\\s*(?:[,/|;()]|$)))*)`, "iu");
const LABELED_DUE = new RegExp(`${DUE}\\s*[:：]\\s*(${DATE.source})(?:\\s*까지)?`, "iu");
const tidy = (s) => s.replace(/\(\s*[,/|;·]*\s*\)/g, " ").replace(/\s+/g, " ").replace(/^[\s,/|;·:~-]+|[\s,/|;·:~-]+$/g, "");

/** Markdown marks away, link names kept. */
const plain = (s) =>
  s
    .replace(/!?\[\[([^\]|]*?)\\?\|([^\]]*)\]\]/g, "$2")
    .replace(/!?\[\[([^\]]*)\]\]/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]*>/g, "")
    .replace(/(\*\*|__|==|~~|`)/g, "")
    .replace(/\s\^[\w-]+$/, "")
    .trim();

/**
 * `보고서 작성 (홍길동 / 12-30)`, `담당: 홍길동, 기한: 12월 30일`, `@홍길동 📅 2026-12-30` → title, person and due date.
 * A date or name that is not marked as one stays in the title: the user sees both and can fill them in.
 */
function readTask(text, base) {
  let rest = plain(text);
  let who = "";
  let due = "";
  const take = (re, use) => {
    const m = re.exec(rest);
    if (m && use(m) !== false) rest = rest.slice(0, m.index) + " " + rest.slice(m.index + m[0].length);
  };
  take(/📅\s*(\d{4}-\d{2}-\d{2})/u, (m) => (due = dateIn(m[1], base)?.iso ?? "") !== "");
  take(LABELED_DUE, (m) => {
    const d = dateIn(m[1], base);
    if (!d) return false;
    due ||= d.iso;
  });
  take(LABELED_WHO, (m) => void (who = tidy(m[1] + m[2])));
  take(/(?:^|\s)@([\p{L}\p{N}_.-]+)/u, (m) => void (who ||= m[1]));
  // (담당 / 기한): the form of the app's own meeting template, in either order.
  for (const m of [...rest.matchAll(/\(([^()]*)\)/g)].reverse()) {
    const d = dateIn(m[1], base);
    const other = tidy((d ? m[1].replace(d.text, " ") : m[1]).replace(/까지/g, " "));
    const pair = !d && /^(.{1,20}?)\s+\/\s+(.+)$/.exec(m[1].trim());
    if (d && other.length <= 20) {
      due ||= d.iso;
      if (other) who ||= other;
    } else if (pair && !who) who = pair[1].trim();
    else continue;
    rest = rest.slice(0, m.index) + " " + rest.slice(m.index + m[0].length);
    break;
  }
  if (!due)
    take(new RegExp(`~?\\s*(${DATE.source})\\s*까지`), (m) => {
      const d = dateIn(m[1], base);
      if (!d) return false;
      due = d.iso;
    });
  return { title: tidy(rest), who, due };
}

// ---------- reading the meeting note ----------

const isDecision = (s) => /결정|합의|의결|decision/i.test(s);
const isAction = (s) => /후속|할\s*일|액션|실행\s*(?:항목|과제|계획)|조치|다음\s*단계|action|to-?do|next\s*step/i.test(s);
/** What a heading's section holds: decisions, follow-up tasks, both, or null for neither. */
const kindOf = (s) => (isDecision(s) ? (isAction(s) ? "both" : "decision") : isAction(s) ? "action" : null);
/** Left over from a template, or saying there is none. */
const isBlank = (s) => !s || /^\(?\s*담당자?\s*\/\s*(?:기한|마감일?)\s*\)?$/.test(s) || /^(?:해당\s*(?:사항\s*)?)?없음\.?$/.test(s) || /^[-–—.…]+$/.test(s);

/** The cells of a table line, split at each `|` that has no backslash before it. */
function cellsOf(line) {
  const cells = line.trim().replace(/\\\|/g, "\u0000").replace(/^\||\|$/g, "").split("|");
  return cells.map((c) => c.replace(/\u0000/g, "|").trim());
}

/** The table's rows as `{ text, who, due }`, its columns told by their headings. */
function tableRows(lines) {
  const head = cellsOf(lines[0]).map(plain);
  const whoAt = head.findIndex((h) => /담당|책임|owner|assignee/i.test(h));
  const dueAt = head.findIndex((h) => /기한|마감|완료|납기|일정|due/i.test(h));
  const free = (i) => i !== whoAt && i !== dueAt;
  let textAt = head.findIndex((h, i) => free(i) && /내용|할\s*일|작업|업무|항목|조치|결정|과제|task|action/i.test(h));
  if (textAt < 0) textAt = head.findIndex((h, i) => free(i) && !/^(?:no\.?|번호|순번|#|구분)?$/i.test(h));
  if (textAt < 0) return [];
  return lines.slice(2).map((l) => {
    const c = cellsOf(l);
    return { text: c[textAt] ?? "", who: plain(c[whoAt] ?? ""), due: plain(c[dueAt] ?? "") };
  });
}

function frontmatterEnd(lines) {
  if (lines[0]?.replace(/^\uFEFF/, "").trimEnd() !== "---") return 0;
  return lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(l)) + 1;
}

/** The day of the meeting: its `date` property, else "일시: …", else today. */
function meetingDay(lines, body) {
  const today = localToday();
  const from = [lines.slice(0, body).find((l) => /^(?:date|날짜|일시)\s*:/i.test(l)), lines.slice(body).find((l) => /^[\s*-]*(?:회의\s*)?(?:일시|날짜|일자)\**\s*[:：]/.test(l))];
  for (const l of from) {
    const d = l && /\d{4}/.test(l) && dateIn(l, today);
    if (d) return d.iso;
  }
  return today;
}

/** `{ decisions: [{ text, notes }], tasks: [{ text, title, who, due, done, notes }] }` of a meeting note. */
function readMeeting(text) {
  const lines = text.split(/\r?\n/);
  const body = frontmatterEnd(lines);
  const base = meetingDay(lines, body);
  const decisions = [];
  const tasks = [];
  let section = null; // { kind, level }
  let callout = null;
  let fence = null;
  let firstHeading = true;
  let item = null; // the item that deeper lines belong to: { indent, entry, task }

  const add = (raw, kind, box, indent, given) => {
    item = null;
    const read = readTask(raw, base);
    if (given) {
      read.who ||= given.who;
      read.due ||= dateIn(given.due, base)?.iso ?? "";
    }
    if (isBlank(plain(raw)) || isBlank(read.title)) return;
    const task = box !== undefined || kind === "action" || (kind === "both" && !!(read.who || read.due));
    const entry = task ? { ...read, text: plain(raw), done: !!box && box !== " ", notes: [] } : { text: plain(raw), notes: [] };
    if (task && given && (given.who || given.due)) entry.text += ` (${[given.who, given.due].filter(Boolean).join(" / ")})`;
    (task ? tasks : decisions).push(entry);
    item = { indent, entry, task };
  };
  /** A line below an item: its person or due date, else a note to it. */
  const addNote = (raw) => {
    const { entry, task } = item;
    const t = plain(raw);
    if (!t) return;
    entry.notes.push(t);
    if (!task || !new RegExp(`^(?:${WHO}|${DUE})\\s*[:：]`, "iu").test(t)) return;
    const read = readTask(t, base);
    entry.who ||= read.who;
    entry.due ||= read.due;
  };

  for (let i = body; i < lines.length; i++) {
    const quoted = /^\s*>/.test(lines[i]);
    const line = lines[i].replace(/^(?:\s*>)+ ?/, "");
    const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && !mark[2].trim() && mark[1][0] === fence[0] && mark[1].length >= fence.length) fence = null;
      continue;
    }
    if (mark) {
      fence = mark[1];
      continue;
    }
    if (!quoted && callout) (callout = null), (item = null);
    const box = quoted && /^\s*\[!([^\]]+)\][-+]?\s*(.*)$/.exec(line);
    if (box) {
      const kind = kindOf(box[1]);
      callout = { kind };
      item = null;
      if (kind && box[2] && !kindOf(box[2])) add(box[2], kind, undefined, 0);
      continue;
    }
    const heading = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading && !quoted) {
      const level = heading[1].length;
      const kind = kindOf(plain(heading[2]));
      // The note's own title ("# 의사결정 회의") opens no section.
      const title = firstHeading && level === 1;
      firstHeading = false;
      if (kind && !title) section = { kind, level };
      else if (section && level <= section.level) section = null;
      item = null;
      continue;
    }
    // "**결정 사항**" or "결정 사항:" alone in a line, used as a heading.
    const label = !quoted && (/^\*\*([^*]{1,30})\*\*\s*[:：]?\s*$/.exec(line) || /^([^\s\-*+|>\d][^:：]{0,29})[:：]\s*$/.exec(line));
    if (label) {
      const kind = kindOf(label[1]);
      if (kind) section = { kind, level: 7 };
      else if (section?.level === 7) section = null;
      item = null;
      continue;
    }
    const kind = callout ? callout.kind : (section?.kind ?? null);
    if (!line.trim()) continue;
    if (kind && /^\s*\|/.test(line) && /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1]?.replace(/^(?:\s*>)+ ?/, "") ?? "")) {
      let end = i + 2;
      const at = (n) => lines[n].replace(/^(?:\s*>)+ ?/, "");
      while (end < lines.length && /^\s*\|/.test(at(end))) end++;
      for (const r of tableRows(lines.slice(i, end).map((_, n) => at(i + n)))) add(r.text, kind, undefined, 0, r);
      item = null;
      i = end - 1;
      continue;
    }
    const li = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[([ xX])\](?:\s+|$))?(.*)$/.exec(line);
    const indent = (li ? li[1] : /^\s*/.exec(line)[0]).replace(/\t/g, "    ").length;
    if (li && li[2] !== undefined) add(li[3], kind, li[2], indent);
    else if (item && indent > item.indent) addNote(li ? li[3] : line);
    else if (kind) add(li ? li[3] : line, kind, undefined, indent);
    else item = null;
  }
  return { decisions, tasks };
}

/** Whether the note is `#비공개`: notes made from it must be too. */
function isPrivate(text) {
  const lines = text.split(/\r?\n/);
  const body = frontmatterEnd(lines);
  const tag = /(?<![\p{L}\p{N}_-])비공개(?![\p{L}\p{N}_-])/u;
  return tag.test(lines.slice(0, body).join("\n")) || /#비공개(?![\p{L}\p{N}_-])/u.test(lines.slice(body).join("\n"));
}

// ---------- the task notes ----------

/** A text as a file name Windows takes and a wiki link can hold. */
function fileName(title) {
  let s = title.normalize("NFC").replace(/[\\/:*?"<>|#^[\]\u0000-\u001F]/g, " ").replace(/\s+/g, " ").trim();
  s = [...s].slice(0, 80).join("").replace(/[.\s]+$/, "");
  if (/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s) || s.startsWith(".")) s = `작업 ${s}`;
  return s;
}

const yaml = (s) => (/^[\p{L}][\p{L}\p{N} ]*$/u.test(s) && !/^(?:true|false|null|yes|no|on|off)$/i.test(s) ? s : JSON.stringify(s));

/** A link by path to the meeting note, for a note in `folder`. */
function linkTo(path, folder) {
  const title = titleOf(path);
  const target = path.replace(/\.md$/i, "");
  if (/[[\]#^|]/.test(target)) {
    // [[ ]] can't hold these characters: a Markdown link can, its address read from the new note's folder.
    const from = folder ? folder.split("/") : [];
    const to = path.split("/");
    while (from.length && to.length > 1 && from[0] === to[0]) from.shift(), to.shift();
    const address = encodeURI([...from.map(() => ".."), ...to].join("/")).replace(/[()#[\]^|]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
    return `[${title.replace(/\[/g, "(").replace(/\]/g, ")")}](${address})`;
  }
  // "v1.2" would read as a file name without .md.
  return `[[${/\.[a-z0-9]{1,8}$/i.test(target) ? target + ".md" : target}|${title}]]`;
}

function taskNote(task, decisions, meeting, folder) {
  const prop = (key, value) => (value ? `${key}: ${yaml(value)}` : `${key}: `);
  const lines = ["---", "type: task", "status: 할 일", prop("담당자", task.who), task.due ? `마감일: ${task.due}` : "마감일: ", `created: ${localToday()}`];
  if (meeting.private) lines.push("tags: [비공개]");
  lines.push("---", `# ${task.title}`, "", `- 회의록: ${linkTo(meeting.path, folder)}`);
  if (task.text !== task.title) lines.push(`- 회의록 원문: ${task.text}`);
  if (task.notes.length) lines.push("", "## 세부 내용", "", ...task.notes.map((n) => `- ${n}`));
  if (decisions.length) lines.push("", "## 회의 결정 사항", "", ...decisions.flatMap((d) => [`- ${d.text}`, ...d.notes.map((n) => `  - ${n}`)]));
  return lines.join("\n") + "\n";
}

// ---------- panel ----------

/** What is shown for confirming: `{ path, private, folder, decisions, tasks }`; null: nothing yet. */
let preview = null;
let made = [];
let busy = false;

const listPaths = async () => (await notevine.notes.list()).map((n) => n.path).filter((p) => /\.md$/i.test(p));

function allFolders(paths) {
  const out = new Set([""]);
  for (const p of paths) for (let f = parentOf(p); f && !out.has(f); f = parentOf(f)) out.add(f);
  return [...out].sort(byName.compare);
}

async function render() {
  if (!preview) {
    const open = await notevine.notes.active();
    const isNote = open && /\.md$/i.test(open);
    return notevine.panel.set(
      (made.length ? `<p><b>작업 노트 ${made.length}개를 만들었습니다</b></p><ul>${made.map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul><hr>` : "") +
        (isNote ? `<p>열린 노트: <b>${escapeHtml(titleOf(open))}</b></p><p><button data-action="read">결정 사항·후속 작업 추리기</button></p>` : "<p>회의록을 열어 주세요.</p>"),
    );
  }
  const { path, folder, decisions, tasks } = preview;
  const folders = allFolders(await listPaths());
  if (!folders.includes(folder)) folders.push(folder);
  const check = (name, on) => `<input type="checkbox" name="${name}"${on ? " checked" : ""}>`;
  const decisionHtml = decisions
    .map((d, i) => `<li><label>${check(`g${i}`, d.on)} ${escapeHtml(d.text)}</label>${d.notes.length ? `<br><small>${escapeHtml(d.notes.join(" · "))}</small>` : ""}</li>`)
    .join("");
  const taskHtml = tasks
    .map(
      (t, i) =>
        `<hr><p><label>${check(`a${i}`, t.on)} <b>작업 ${i + 1}</b></label>${t.done ? " <small>(완료 표시됨)</small>" : ""}${t.exists ? " <small>(같은 이름의 노트가 있음)</small>" : ""}</p>` +
        `<p><label>제목<br><textarea name="t${i}" rows="2">${escapeHtml(t.title)}</textarea></label></p>` +
        `<p><label>담당자 <input name="w${i}" value="${escapeHtml(t.who)}"></label></p>` +
        `<p><label>마감일 <input type="date" name="d${i}" value="${t.due}"></label></p>` +
        (t.text !== t.title ? `<p><small>원문: ${escapeHtml(t.text)}</small></p>` : "") +
        (t.notes.length ? `<p><small>세부: ${escapeHtml(t.notes.join(" · "))}</small></p>` : ""),
    )
    .join("");
  const option = (f) => `<option value="${escapeHtml(f)}"${f === folder ? " selected" : ""}>${escapeHtml(f || "(노트 폴더 맨 위)")}</option>`;
  await notevine.panel.set(
    `<p>회의록: <b>${escapeHtml(path)}</b></p>` +
      `<h4>결정 사항 ${decisions.length}건</h4>` +
      (decisions.length ? `<p><small>고른 것은 작업 노트마다 함께 적습니다.</small></p><ul>${decisionHtml}</ul>` : "<p>찾지 못했습니다.</p>") +
      `<h4>후속 작업 ${tasks.length}건</h4>` +
      (tasks.length
        ? `${taskHtml}<hr><p><label>만들 폴더 <select name="folder" data-folder="1">${folders.map(option).join("")}</select></label></p><p><button data-action="make">고른 작업을 노트로 만들기</button> <button data-action="cancel">취소</button></p>`
        : `<p>찾지 못했습니다. '할 일'이나 '후속 작업' 제목 아래의 목록, 또는 <code>- [ ]</code> 줄을 찾습니다.</p><p><button data-action="cancel">닫기</button></p>`),
  );
}

async function read() {
  const path = await notevine.notes.active();
  if (!path || !/\.md$/i.test(path)) return notevine.ui.toast("회의록을 연 뒤 실행해 주세요", "error");
  const text = await notevine.notes.read(path);
  const { decisions, tasks } = readMeeting(text);
  const names = new Set((await listPaths()).map((p) => nameKey(titleOf(p))));
  made = [];
  preview = {
    path,
    private: isPrivate(text),
    folder: parentOf(path),
    decisions: decisions.map((d) => ({ ...d, on: true })),
    // Finished ones, and those that seem to have a note already, are for the user to pick.
    tasks: tasks.map((t) => {
      const exists = names.has(nameKey(fileName(t.title)));
      return { ...t, exists, on: !t.done && !exists };
    }),
  };
  await render();
  await notevine.ui.toast(`결정 사항 ${decisions.length}건, 후속 작업 ${tasks.length}건을 찾았습니다. 오른쪽 패널에서 확인하세요`);
}

/** Keeps what the user changed in the panel. */
function takeTyped(values) {
  preview.folder = String(values.folder ?? preview.folder);
  preview.decisions.forEach((d, i) => (d.on = !!values[`g${i}`]));
  preview.tasks.forEach((t, i) => {
    t.on = !!values[`a${i}`];
    t.title = String(values[`t${i}`] ?? t.title).replace(/\s+/g, " ").trim();
    t.who = String(values[`w${i}`] ?? t.who).trim();
    t.due = String(values[`d${i}`] ?? t.due);
  });
}

async function make(values) {
  takeTyped(values);
  const { folder, tasks } = preview;
  const picked = tasks.filter((t) => t.on);
  if (!picked.length) return notevine.ui.toast("노트로 만들 작업을 골라 주세요", "error");
  if (picked.some((t) => !fileName(t.title))) return notevine.ui.toast("제목이 비었거나 노트 이름으로 쓸 수 없는 작업이 있습니다", "error");
  const decisions = preview.decisions.filter((d) => d.on);
  const taken = new Set((await listPaths()).filter((p) => nameKey(parentOf(p)) === nameKey(folder)).map((p) => nameKey(titleOf(p))));
  const done = [];
  let failure = null;
  for (const t of picked) {
    const name = fileName(t.title);
    let free = name;
    for (let n = 1; taken.has(nameKey(free)); n++) free = `${name} ${n}`;
    try {
      made.push(await notevine.notes.create(folder, free, taskNote(t, decisions, preview, folder)));
      taken.add(nameKey(free));
      done.push(t);
    } catch (e) {
      failure = e;
      break;
    }
  }
  if (failure) {
    // What was made leaves the list, so trying again does not make it twice.
    preview.tasks = tasks.filter((t) => !done.includes(t));
    await render();
    return notevine.ui.toast(`작업 노트 ${done.length}개를 만든 뒤 멈췄습니다: ${failure.message}`, "error");
  }
  preview = null;
  await render();
  await notevine.ui.toast(`작업 노트 ${done.length}개를 만들었습니다`);
}

/** One thing at a time: a second press of the button must not make the notes twice. */
async function once(work) {
  if (busy) return;
  busy = true;
  try {
    await work();
  } catch (e) {
    await notevine.ui.toast(e.message, "error");
  } finally {
    busy = false;
  }
}

notevine.panel.show("회의록 후속 작업");
notevine.panel.onAction((action, _arg, values) =>
  once(async () => {
    if (action === "read") return read();
    if (!preview) return;
    if (action === "make") return make(values);
    preview = null;
    return render();
  }),
);
// While something waits to be confirmed the panel stays as it is, whatever note is opened.
// The app changes the box itself (data-folder), so what is typed in the panel stays.
notevine.on("folder-select", (path) => {
  if (preview) preview.folder = path;
});
notevine.on("note-open", () => {
  if (preview) return;
  made = [];
  return render();
});
notevine.commands.add({ id: "read", name: "열린 회의록에서 후속 작업 추리기", run: () => once(read) });
render();
