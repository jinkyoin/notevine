// 강조 상자 모아 보기: 고른 폴더(하위 폴더 포함)의 노트에 있는 강조 상자를 모아 유형·제목·본문·노트 경로를 보여 준다.
// 무엇이 상자이고 어떤 유형인지는 앱이 읽기 모드와 같은 해석으로 알려 준다(notes.callouts). 노트는 고치지 않는다.

/** Callouts drawn at once; the rest after "더 보기". */
const PAGE = 100;
/** Longer texts are cut until "본문 모두 보기": in letters, and in lines. */
const LONG = 300;
const LINES = 8;
const byName = new Intl.Collator("ko", { numeric: true });

const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const folderLabel = (f) => f || "(노트 폴더 맨 위)";

let folder = "";
/** Goes up with each pick, so the panel is drawn again even when only its box was changed by hand. */
let turn = 0;
/** `{ folder, checked, types, found, unread }` of the last search. */
let result = null;
/** The type shown; "" for all. */
let type = "";
let shown = PAGE;
/** Places in `result.found` whose whole text is shown. */
let whole = new Set();
/** The running search; a newer one stops it. */
let run = 0;

/** Another folder: what was gathered in the one before goes, also a search still running. */
function setFolder(path) {
  if (path === folder) return;
  folder = path;
  result = null;
  run++;
}

const listNotes = async () => (await notevine.notes.list()).map((n) => n.path).filter((p) => /\.md$/i.test(p));

function allFolders(paths) {
  const out = new Set();
  for (const p of paths) for (let f = parentOf(p); f && !out.has(f); f = parentOf(f)) out.add(f);
  return [...out];
}

/** A callout drawn as in the read view, in its type's color (`callout-<kind>`, the app's CSS). The app made the HTML safe. */
function calloutHtml(c) {
  const cut = !whole.has(c.i) && (c.text.length > LONG || c.text.split("\n").length > LINES);
  const title = c.title ? `${c.titleHtml} <small>${escapeHtml(c.type)} · ${c.line}번째 줄</small>` : `${escapeHtml(c.type)} <small>${c.line}번째 줄</small>`;
  return (
    `<div class="callout callout-${c.kind}"><div class="callout-title"><span class="callout-icon">${escapeHtml(c.icon)}</span>${title}</div>` +
    (c.html.trim() ? `<div class="callout-body${cut ? " cut" : ""}">${c.html}</div>` : "") +
    (cut ? `<p><button data-action="whole" data-arg="${c.i}">본문 모두 보기</button></p>` : "") +
    "</div>"
  );
}

function resultHtml() {
  if (!result) return "";
  const { found, types, unread } = result;
  let html = `<hr><p><b>${found.length ? `강조 상자 ${found.length}개` : "강조 상자를 찾지 못했습니다"}</b><br><small>폴더: ${escapeHtml(folderLabel(result.folder))}, 하위 폴더 포함 · 노트 ${result.checked}개 확인</small></p>`;
  if (unread.length) html += `<p>읽지 못한 노트 ${unread.length}개</p><ul>${unread.slice(0, 20).map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul>`;
  if (!found.length) return html;
  const button = (value, label, count, kind) => {
    const text = `${escapeHtml(label)} ${count}`;
    const on = value === type;
    return `<button${kind ? ` class="callout callout-${kind}${on ? " on" : ""}"` : ""} data-action="type" data-arg="${escapeHtml(value)}"${count ? "" : " disabled"}>${on ? `<b>✓ ${text}</b>` : text}</button>`;
  };
  html += `<p>${[button("", "전체", found.length), ...types.map((t) => button(t.type, `${t.icon} ${t.type}`, found.filter((c) => c.type === t.type).length, t.kind))].join(" ")}</p>`;
  const picked = found.map((c, i) => ({ ...c, i })).filter((c) => !type || c.type === type);
  let path = null;
  for (const c of picked.slice(0, shown)) {
    if (c.path !== path) html += `<p class="callout-path"><b>${escapeHtml(c.path)}</b></p>`;
    path = c.path;
    html += calloutHtml(c);
  }
  if (picked.length > shown) html += `<p><button data-action="more">더 보기 (${picked.length - shown}개 남음)</button></p>`;
  return html;
}

async function render(status = "") {
  const folders = allFolders(await listNotes());
  // A folder without notes can be picked in the tree too.
  if (folder && !folders.includes(folder)) folders.push(folder);
  folders.sort(byName.compare);
  const option = (f) => `<option value="${escapeHtml(f)}"${f === folder ? " selected" : ""}>${escapeHtml(folderLabel(f))}</option>`;
  await notevine.panel.set(
    `<p><label>폴더 <select name="folder" data-arg="${turn}">${["", ...folders].map(option).join("")}</select></label> <button data-action="collect">모으기</button></p>` +
      (status ? `<p>${escapeHtml(status)}</p>` : resultHtml()),
  );
}

async function collect(target) {
  setFolder(target);
  const mine = ++run;
  const prefix = target ? target + "/" : "";
  const paths = (await listNotes()).filter((p) => p.startsWith(prefix)).sort(byName.compare);
  const types = await notevine.notes.calloutTypes();
  // Another folder was picked meanwhile: the panel is that one's now.
  if (mine !== run) return;
  await render(`노트 ${paths.length}개에서 찾고 있습니다…`);
  const lists = [];
  const unread = [];
  let next = 0;
  const worker = async () => {
    while (next < paths.length && mine === run) {
      const i = next++;
      try {
        lists[i] = (await notevine.notes.callouts(paths[i])).map((c) => ({ ...c, path: paths[i] }));
      } catch {
        unread.push(paths[i]);
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  if (mine !== run) return;
  result = { folder: target, checked: paths.length - unread.length, types, found: lists.flat().filter(Boolean), unread: unread.sort(byName.compare) };
  // The type picked before stays while it still has something to show.
  if (!result.found.some((c) => c.type === type)) type = "";
  shown = PAGE;
  whole = new Set();
  await render();
}

/** Runs `work`; when it fails, says why and takes the "찾고 있습니다" line away. */
async function guarded(work) {
  try {
    await work();
  } catch (e) {
    await notevine.ui.toast(e.message, "error");
    await render();
  }
}

notevine.panel.show("강조 상자 모아 보기");
notevine.panel.onAction((action, arg, values) =>
  guarded(async () => {
    if (action === "collect") return collect(String(values.folder ?? ""));
    setFolder(String(values.folder ?? folder));
    if (action === "type") {
      type = arg ?? "";
      shown = PAGE;
    }
    if (action === "more") shown += PAGE;
    if (action === "whole") whole.add(Number(arg));
    return render();
  }),
);
// While something gathered is shown the folder stays, so the notes in the list can be opened one after another.
notevine.on("note-open", (path) => {
  if (!path || result || parentOf(path) === folder) return;
  setFolder(parentOf(path));
  return render();
});
notevine.on("folder-select", (path) => {
  setFolder(path);
  turn++;
  return render();
});
notevine.folderMenu.add({ id: "collect", name: "이 폴더 강조 상자 모아 보기", run: (path) => guarded(() => collect(path)) });
notevine.commands.add({ id: "collect", name: "현재 폴더에서 모으기", run: () => guarded(() => collect(folder)) });
guarded(async () => {
  const open = await notevine.notes.active();
  if (open) folder = parentOf(open);
  await render();
});
