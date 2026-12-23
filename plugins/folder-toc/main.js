// 폴더 목차: 폴더 안 노트와 다른 파일(PDF, 엑셀, 그림 등)을 링크한 "<폴더 이름> 목차" 노트를 만들고 새로 고친다.
// 두 표시(START, END) 사이만 다시 쓰고, 그 밖에 사용자가 쓴 글은 건드리지 않는다.

const START = "<!-- 목차 시작 (이 표시 사이는 '폴더 목차' 플러그인이 다시 씁니다) -->";
const END = "<!-- 목차 끝 -->";
const BLOCK = /<!-- 목차 시작[^\n]*-->[\s\S]*?<!-- 목차 끝 -->/;
const TOP = "전체";
const byName = new Intl.Collator("ko", { numeric: true });

const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const baseOf = (path) => path.slice(path.lastIndexOf("/") + 1);
const isNote = (path) => /\.md$/i.test(path);
/** What the app opens as a file. A link to a file without one would make a new note of that name. */
const EXTENSION = /\.[a-z0-9]{1,8}$/i;
/** Files Windows and Office leave behind. */
const isLeftover = (path) => /^(?:~\$.*|desktop\.ini|thumbs\.db)$/i.test(baseOf(path));
const titleOf = (path) => baseOf(path).replace(/\.md$/i, "");
const tocName = (folder) => `${folder ? baseOf(folder) : TOP} 목차`;
const tocPath = (folder) => (folder ? folder + "/" : "") + tocName(folder) + ".md";
const same = (a, b) => a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();
const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const escapeMd = (s) => s.replace(/[\\`*_[\]<>#]/g, "\\$&");

/** A link by path, so notes with the same name are told apart. `from`: the contents note's folder. */
function link(path, from) {
  const title = titleOf(path);
  const target = path.replace(/\.md$/i, "");
  // [[ ]] can't hold these characters: a Markdown link can.
  if (/[[\]#^|]/.test(target)) {
    // Its address is read from the contents note's folder.
    const address = encodeURI(from ? path.slice(from.length + 1) : path).replace(/[()#[\]^|]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
    return `[${title.replace(/\[/g, "(").replace(/\]/g, ")")}](${address})`;
  }
  // "v1.2" would read as a file name without .md. Other files keep their extension.
  const to = isNote(path) && EXTENSION.test(target) ? target + ".md" : target;
  return to === title ? `[[${title}]]` : `[[${to}|${title}]]`;
}

/** The folders below `folder` that hold notes or files, and those directly in it: notes first. */
function childrenOf(paths, folder) {
  const prefix = folder ? folder + "/" : "";
  const notes = [];
  const folders = new Set();
  for (const p of paths) {
    if (!p.startsWith(prefix)) continue;
    const rest = p.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash < 0) notes.push(p);
    else folders.add(prefix + rest.slice(0, slash));
  }
  notes.sort((a, b) => isNote(b) - isNote(a) || byName.compare(titleOf(a), titleOf(b)));
  return { notes, folders: [...folders].sort((a, b) => byName.compare(baseOf(a), baseOf(b))) };
}

/** The list for `folder`: a subfolder with its own contents note is linked, others are listed inside. */
function listLines(paths, folder, depth = 0, from = folder) {
  const pad = "  ".repeat(depth);
  const own = tocPath(folder);
  const { notes, folders } = childrenOf(paths, folder);
  const lines = notes.filter((p) => !same(p, own) && titleOf(p) !== "_안내").map((p) => `${pad}- ${link(p, from)}`);
  for (const f of folders) {
    const toc = paths.find((p) => same(p, tocPath(f)));
    if (toc) lines.push(`${pad}- ${link(toc, from)}`);
    else {
      const inside = listLines(paths, f, depth + 1, from);
      if (inside.length) lines.push(`${pad}- **${escapeMd(baseOf(f))}**`, ...inside);
    }
  }
  return lines;
}

/** Notes and other files. An app from before `files.list` gives notes only. */
async function listPaths() {
  const notes = (await notevine.notes.list()).map((n) => n.path).filter(isNote);
  const files = notevine.files ? (await notevine.files.list()).map((f) => f.path) : [];
  return [...notes, ...files.filter((p) => !isNote(p) && EXTENSION.test(p) && !isLeftover(p))];
}

/** Makes or updates the contents note of `folder`. `onlyMarked`: leave a note without the marks alone. */
async function writeToc(folder, onlyMarked = false) {
  const paths = await listPaths();
  const lines = listLines(paths, folder);
  const existing = paths.find((p) => same(p, tocPath(folder)));
  if (!existing) {
    if (onlyMarked || !lines.length) return null;
    const block = `${START}\n${lines.join("\n")}\n${END}`;
    await notevine.notes.create(folder, tocName(folder), `---\ntype: 목차\n---\n# ${tocName(folder)}\n\n${block}\n`);
    return "made";
  }
  // Read right before writing: nothing typed in the note meanwhile is lost.
  const text = await notevine.notes.read(existing);
  const marked = BLOCK.test(text);
  if (onlyMarked && !marked) return null;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const block = [START, ...lines, END].join(eol);
  const next = marked ? text.replace(BLOCK, () => block) : text.replace(/\s*$/, "") + eol + eol + block + eol;
  if (next === text) return "same";
  await notevine.notes.write(existing, next);
  return "updated";
}

/** Contents notes above `folder`: they now link to its contents note instead of listing its notes. */
async function updateAbove(folder) {
  for (let f = folder; f; ) {
    f = parentOf(f);
    await writeToc(f, true);
  }
}

let busy = false;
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
  await render();
}

const make = (folder) =>
  once(async () => {
    picked = folder; // stays selected when the panel is drawn again
    const done = await writeToc(folder);
    if (done === "made") await updateAbove(folder);
    const name = tocName(folder);
    await notevine.ui.toast(
      done === "made" ? `"${name}" 노트를 만들었습니다`
      : done === "updated" ? `"${name}" 노트를 새로 고쳤습니다`
      : done === "same" ? `"${name}" 노트는 이미 최신입니다`
      : "이 폴더에는 링크할 노트나 파일이 없습니다",
    );
  });

const refreshAll = () =>
  once(async () => {
    const paths = await listPaths();
    const folders = ["", ...allFolders(paths)].filter((f) => paths.some((p) => same(p, tocPath(f))));
    let updated = 0;
    for (const f of folders) if ((await writeToc(f, true)) === "updated") updated++;
    await notevine.ui.toast(updated ? `목차 ${updated}개를 새로 고쳤습니다` : "새로 고칠 목차가 없습니다");
  });

function allFolders(paths) {
  const out = new Set();
  for (const p of paths) for (let f = parentOf(p); f && !out.has(f); f = parentOf(f)) out.add(f);
  return [...out].sort(byName.compare);
}

/** The folder picked in the file tree or used last; null: the open note's. */
let picked = null;
/** Goes up with each pick, so the panel is drawn again even when only its box was changed by hand. */
let turn = 0;
const pick = (folder) => {
  picked = folder;
  turn++;
  return render();
};

/** The panel; the picked folder, or the open note's, is selected. */
async function render() {
  const paths = await listPaths();
  const open = await notevine.notes.active();
  const now = picked ?? (open ? parentOf(open) : "");
  const folders = allFolders(paths);
  // A folder without notes can be picked in the tree too.
  if (now && !folders.includes(now)) folders.push(now), folders.sort(byName.compare);
  const option = (f) => `<option value="${escapeHtml(f)}"${f === now ? " selected" : ""}>${escapeHtml(f || "(노트 폴더 맨 위)")}</option>`;
  await notevine.panel.set(
    `<p><label>폴더 <select name="folder" data-arg="${turn}">${["", ...folders].map(option).join("")}</select></label></p>` +
      `<p><button data-action="make">목차 만들기·고치기</button> <button data-action="all">모든 목차 새로 고침</button></p>`,
  );
}

notevine.panel.show("폴더 목차");
notevine.panel.onAction((action, _arg, values) => (action === "all" ? refreshAll() : make(String(values.folder ?? ""))));
notevine.on("note-open", () => pick(null));
notevine.on("folder-select", pick);
notevine.folderMenu.add({ id: "make", name: "목차 만들기·고치기", run: make });
notevine.commands.add({
  id: "make",
  name: "열린 노트의 폴더 목차 만들기·고치기",
  run: async () => {
    const open = await notevine.notes.active();
    if (!open) return notevine.ui.toast("노트를 연 뒤 실행해 주세요", "error");
    return make(parentOf(open));
  },
});
notevine.commands.add({ id: "all", name: "모든 목차 새로 고침", run: refreshAll });
render();
