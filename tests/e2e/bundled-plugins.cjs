// 노트 점검, 회의록 후속 작업, 선택 영역 서식 정리 플러그인(FR-EXT-02)을 실제 앱에서 확인한다.
// 개발 빌드를 --remote-debugging-port=9222로 띄운 뒤 실행. 사용: node tests/e2e/bundled-plugins.cjs [스크린샷 폴더]
const { chromium } = require("playwright-core");
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const os = require("os");

const SHOTS = process.argv[2] || os.tmpdir();
const VAULT = path.join(os.tmpdir(), "notevine-e2e", "bundled-" + Date.now());
const MEETING = "---\ntype: meeting\ndate: 2026-12-22\n---\n# 주간 회의\n\n## 결정 사항\n\n- 1월에 개통한다\n\n## 할 일\n\n- [ ] 보고서 작성 (홍길동 / 2026-12-30)\n- [ ] 계약서 검토 (김철수 / 1월 5일)\n";
const files = {
  "일/회의.md": MEETING,
  "일/점검.md": "---\ndate: 2026.12.23\n---\n[[없는 노트]] [[KYWA]] [[회의]] [[견적서.xlsx]]\n",
  "일/기관.md": "---\ntype: a\naliases: [KYWA]\n---\n",
  "서식.md": "---\ntype: a\n---\n앞 글\n\n|이름|값|\n|-|-:|\n|홍길동|1|\n\n* 하나\n  + 둘\n\n뒤 글\n",
};
for (const [f, t] of Object.entries(files)) {
  fs.mkdirSync(path.dirname(path.join(VAULT, f)), { recursive: true });
  fs.writeFileSync(path.join(VAULT, f), t);
}
const read = (f) => fs.readFileSync(path.join(VAULT, f), "utf8").replace(/\r\n/g, "\n");
const IDS = ["note-check", "meeting-tasks", "format-selection"];

(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const page = browser.contexts()[0].pages().find((p) => /localhost:1420|tauri\.localhost/.test(p.url()));
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const store = (fn, arg) => page.evaluate(fn, arg);
  const api = (name, ...args) => page.evaluate(([n, a]) => window.__notevineApi[n](...a), [name, args]);
  const open = async () => {
    await page.reload();
    await page.waitForSelector(".main, .start-card");
    await store((v) => window.__notevine.getState().openVault(v), VAULT);
    await page.waitForFunction((v) => window.__notevine.getState().vault?.root === v && window.__notevine.getState().notes.length >= 4, VAULT);
  };
  const openNote = async (p) => {
    await store((x) => window.__notevine.getState().openNote(x), p);
    await page.waitForFunction((x) => window.__notevine.getState().openPath === x && !!window.__notevine.getState().editorApi, p);
  };
  const palette = async (name) => {
    await page.keyboard.press("Control+p");
    await page.waitForSelector(".palette-list");
    await page.keyboard.type(name);
    await page.locator(".palette-list li", { hasText: name }).first().click();
  };
  const panel = (id) => page.locator(`.plugin-panel[data-plugin="${id}"]`);

  await open();
  await api("createSamplePlugins");
  // Files already installed are kept: a run after a change needs the repository's own.
  const common = await api("pluginsFolder");
  for (const id of IDS) for (const f of ["manifest.json", "main.js"]) fs.copyFileSync(path.join(__dirname, "../../plugins", id, f), path.join(common, id, f));
  for (const id of IDS) await api("setPluginGrant", id, true);
  // After a reload the app opens the last folder by itself. Opening it once more meanwhile would close it under the plugins.
  await page.reload();
  await page.waitForFunction((v) => window.__notevine?.getState().vault?.root === v && window.__notevine.getState().notes.length >= 4, VAULT);
  await store(() => window.__notevine.getState().setPanels({ rightOpen: true }));

  // ---------- 노트 점검 ----------
  await openNote("일/점검.md");
  await page.waitForFunction(() => document.querySelector('.plugin-panel[data-plugin="note-check"] select')?.value === "일");
  // The command brings up its section, which was behind another tab.
  await page.locator("#right-tab-info").click();
  await palette("현재 폴더 점검");
  await panel("note-check").getByText("을 찾았습니다").waitFor();
  const found = await panel("note-check").locator("li").allInnerTexts();
  console.log("check:", found);
  assert.equal(found.length, 3, "missing link, no type, bad date");
  assert(found.some((t) => t.includes("[[없는 노트]]")) && found.some((t) => t.includes('"type"')) && found.some((t) => t.includes("2026.12.23")));
  await panel("note-check").locator('input[name="required"]').fill("type, status");
  await panel("note-check").getByRole("button", { name: "속성 이름 저장" }).click();
  await page.waitForFunction(() => window.__notevine.getState().notes.some((n) => n.path === "노트 점검 설정.md"));
  assert(read("노트 점검 설정.md").includes("필수 속성: [type, status]"));
  await panel("note-check").getByRole("button", { name: "점검", exact: true }).click();
  await panel("note-check").getByText('필수 속성 "status"').first().waitFor();
  await panel("note-check").scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(SHOTS, "note-check.png") });

  // ---------- 회의록 후속 작업 ----------
  await openNote("일/회의.md");
  const before = await store(() => window.__notevine.getState().notes.length);
  await palette("후속 작업 추리기");
  const meeting = panel("meeting-tasks");
  await meeting.getByRole("button", { name: "고른 작업을 노트로 만들기" }).waitFor();
  assert.equal(await store(() => window.__notevine.getState().notes.length), before, "nothing made before confirming");
  assert.equal(await meeting.locator('input[name="d1"]').inputValue(), "2027-01-05");
  await meeting.locator('input[name="w1"]').fill("이영희");
  await meeting.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(SHOTS, "meeting-tasks.png") });
  await meeting.getByRole("button", { name: "고른 작업을 노트로 만들기" }).click();
  await meeting.getByText("작업 노트 2개를 만들었습니다").waitFor();
  console.log(read("일/계약서 검토.md"));
  assert(read("일/계약서 검토.md").includes("담당자: 이영희\n마감일: 2027-01-05\n"));
  assert(read("일/보고서 작성.md").includes("담당자: 홍길동\n마감일: 2026-12-30\n"));
  assert.equal(read("일/회의.md"), MEETING, "the meeting note is not changed");
  const back = await api("backlinks", "일/회의.md");
  assert.equal(back.filter((b) => /보고서|계약서/.test(b.path)).length, 2, "task notes link to the meeting note");

  // ---------- 선택 영역 서식 정리 ----------
  await openNote("서식.md");
  const editor = page.locator(".cm-content").first();
  /** Selects `count` whole lines from line `from` (0-based), going up from the end: the table above is a grid of its own. */
  const select = async (from, count) => {
    await editor.locator(".cm-line", { hasText: "뒤 글" }).click();
    await page.keyboard.press("Control+End");
    for (let i = read("서식.md").split("\n").length - 1; i > from; i--) await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Home");
    for (let i = 0; i < count; i++) await page.keyboard.press("Shift+ArrowDown");
    return store(() => window.__notevine.getState().editorApi.selection().text);
  };
  const saved = async (want) => {
    for (let i = 0; i < 50 && !read("서식.md").includes(want); i++) {
      await store(() => window.__notevine.getState().flushEditor());
      await page.waitForTimeout(100);
    }
    assert(read("서식.md").includes(want), read("서식.md"));
  };
  // The table is drawn as a grid, so everything is selected as a user would: Ctrl+A.
  await editor.locator(".cm-line", { hasText: "뒤 글" }).click();
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Control+a");
  await palette("표 열 맞춤");
  await saved("| 이름   |  값 |\n| ------ | --: |\n| 홍길동 |   1 |\n");
  assert(read("서식.md").includes("* 하나\n  + 둘"), "bullets are the other command's");
  // By a shortcut the user sets in 설정 > 단축키.
  await store(() => {
    const s = window.__notevine.getState();
    return s.saveConfig({ ...s.config, keybindings: { ...s.config.keybindings, "plugin.format-selection.unify-bullets": "Ctrl+Alt+U" } });
  });
  const bullets = read("서식.md").split("\n").indexOf("* 하나");
  assert.equal(await select(bullets, 2), "* 하나\n  + 둘\n");
  await page.keyboard.press("Control+Alt+u");
  await saved("- 하나\n  - 둘\n");
  assert(read("서식.md").startsWith("---\ntype: a\n---\n앞 글\n") && read("서식.md").endsWith("\n뒤 글\n"));
  // One step back undoes it.
  await page.keyboard.press("Control+z");
  await saved("* 하나\n  + 둘\n");

  await store(() => window.__notevine.getState().setModal("settings"));
  await page.getByRole("button", { name: "단축키", exact: true }).click();
  assert.equal(await page.getByText("선택 영역 서식 정리: 표 열 맞춤").count(), 1);
  await page.getByRole("button", { name: "플러그인", exact: true }).click();
  await page.waitForSelector(".plugin-row");
  assert.equal(await page.locator(".plugin-row .error-text").count(), 0);
  await page.screenshot({ path: path.join(SHOTS, "bundled-settings.png") });
  await store(() => window.__notevine.getState().setModal(null));
  for (const id of IDS) await api("setPluginGrant", id, false);
  assert.deepEqual(errors, []);
  console.log("OK");
  await browser.close();
})().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
