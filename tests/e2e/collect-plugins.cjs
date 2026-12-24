// 강조 상자 모아 보기, LLMWiki 출처 점검 플러그인(FR-EXT-02)을 실제 앱에서 확인한다.
// 개발 빌드를 --remote-debugging-port=9222로 띄운 뒤 실행. 사용: node tests/e2e/collect-plugins.cjs [스크린샷 폴더]
const { chromium } = require("playwright-core");
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const os = require("os");

const SHOTS = process.argv[2] || os.tmpdir();
const VAULT = path.join(os.tmpdir(), "notevine-e2e", "collect-" + Date.now());
const files = {
  "일/메모.md": "---\ntype: a\n---\n> [!중요] 마감 확인\n> 금요일까지 **보낸다**\n\n```\n> [!주의] 코드 예시\n```\n",
  "일/하위/일정.md": "> [!일정] 개통\n> 1월 5일\n\n> [!note] 영어 이름\n",
  "밖.md": "> [!팁] 폴더 밖\n",
  "위키/정상.md": '---\nsource: "[[원본]]"\nreviewed: 2999-01-01\n---\n',
  "위키/바뀜.md": '---\nsource: "[[원본]]"\nreviewed: 2026-01-01\n---\n',
  "위키/끊김.md": "---\nreviewed: 2026-12-01\n---\n## 출처\n- [[없는 원본]]\n- [표](../자료/표.csv)\n- [[회의록]]\n",
  "위키/없음.md": "글\n",
  "자료/원본.md": "---\nupdated: 2026-06-01\n---\n",
  "자료/표.csv": "a,b\n",
  "가/회의록.md": "",
  "나/회의록.md": "",
};
for (const [f, t] of Object.entries(files)) {
  fs.mkdirSync(path.dirname(path.join(VAULT, f)), { recursive: true });
  fs.writeFileSync(path.join(VAULT, f), t);
}
fs.mkdirSync(path.join(VAULT, "빈 폴더"));
const NOTES = Object.keys(files).filter((f) => f.endsWith(".md")).length;
const unchanged = () => Object.entries(files).forEach(([f, t]) => assert.equal(fs.readFileSync(path.join(VAULT, f), "utf8"), t, f));
const IDS = ["callout-list", "source-check"];

(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const page = browser.contexts()[0].pages().find((p) => /localhost:1420|tauri\.localhost/.test(p.url()));
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const store = (fn, arg) => page.evaluate(fn, arg);
  const api = (name, ...args) => page.evaluate(([n, a]) => window.__notevineApi[n](...a), [name, args]);
  const palette = async (name) => {
    await page.keyboard.press("Control+p");
    await page.waitForSelector(".palette-list");
    await page.keyboard.type(name);
    await page.locator(".palette-list li", { hasText: name }).first().click();
  };
  const panel = (id) => page.locator(`.plugin-panel[data-plugin="${id}"]`);
  const items = async (id) => (await panel(id).locator("li").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  const shot = async (id) => {
    await panel(id).scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOTS, `${id}.png`) });
  };

  await page.reload();
  await page.waitForSelector(".main, .start-card");
  await store((v) => window.__notevine.getState().openVault(v), VAULT);
  await page.waitForFunction(([v, n]) => window.__notevine.getState().vault?.root === v && window.__notevine.getState().notes.length >= n, [VAULT, NOTES]);
  await store(() => {
    const s = window.__notevine.getState();
    return s.saveConfig({ ...s.config, callout_types: [{ name: "일정", icon: "📅", color: "#2f9e44" }] });
  });
  await api("createSamplePlugins");
  // Files already installed are kept: a run after a change needs the repository's own.
  const common = await api("pluginsFolder");
  for (const id of IDS) for (const f of ["manifest.json", "main.js"]) fs.copyFileSync(path.join(__dirname, "../../plugins", id, f), path.join(common, id, f));
  for (const id of IDS) await api("setPluginGrant", id, true);
  // After a reload the app opens the last folder by itself. Opening it once more meanwhile would close it under the plugins.
  await page.reload();
  await page.waitForFunction(([v, n]) => window.__notevine?.getState().vault?.root === v && window.__notevine.getState().notes.length >= n, [VAULT, NOTES]);
  await store(() => window.__notevine.getState().setPanels({ rightOpen: true }));

  // ---------- 강조 상자 모아 보기 ----------
  await store(() => window.__notevine.getState().openNote("일/메모.md"));
  await page.waitForFunction(() => document.querySelector('.plugin-panel[data-plugin="callout-list"] select')?.value === "일");
  await palette("현재 폴더에서 모으기");
  await panel("callout-list").getByText("강조 상자 3개").waitFor();
  const boxes = panel("callout-list").locator("div.callout");
  const found = (await boxes.allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim());
  console.log("callouts:", found);
  assert.deepEqual(found, ["!마감 확인 중요 · 4번째 줄 금요일까지 보낸다", "📅개통 일정 · 1번째 줄 1월 5일", "i영어 이름 참고 · 4번째 줄"]);
  // Each in its type's color, the added type too.
  const colors = await boxes.evaluateAll((els) => els.map((e) => getComputedStyle(e).borderLeftColor));
  assert.deepEqual(colors, ["rgb(224, 49, 49)", "rgb(47, 158, 68)", "rgb(28, 126, 214)"]);
  assert.equal(await panel("callout-list").getByText("일/하위/일정.md").count(), 1);
  await shot("callout-list");
  await panel("callout-list").getByRole("button", { name: /일정 1/ }).click();
  await page.waitForFunction(() => document.querySelectorAll('.plugin-panel[data-plugin="callout-list"] div.callout').length === 1);

  // A folder pressed in the file tree is picked in the panel.
  const tree = (name) => page.locator(".tree-row", { hasText: new RegExp(`^${name}\\d*$`) }).first().click();
  const picked = (id, folder) => page.waitForFunction(([i, f]) => document.querySelector(`.plugin-panel[data-plugin="${i}"] select[name="folder"]`)?.value === f, [id, folder]);
  await tree("자료");
  await picked("callout-list", "자료");
  await page.waitForFunction(() => !document.querySelector('.plugin-panel[data-plugin="callout-list"] div.callout'));
  await tree("가");
  await picked("callout-list", "가");

  // ---------- LLMWiki 출처 점검 ----------
  const before = await store(() => window.__notevine.getState().notes.length);
  await palette("고른 폴더 출처 점검");
  await panel("source-check").getByText("설정이 필요합니다").waitFor();
  // The folder was picked in the file tree above: only the place for sources is left.
  assert.equal((await items("source-check")).length, 1, "only what to set");
  await picked("source-check", "가");
  assert.equal(await store(() => window.__notevine.getState().notes.length), before, "nothing made");
  await shot("source-check");
  // What is typed stays when a folder is pressed in the file tree, with or without notes in it.
  await panel("source-check").locator('input[name="exclude"]').fill("raw");
  await tree("빈 폴더");
  await picked("source-check", "빈 폴더");
  await tree("위키");
  await picked("source-check", "위키");
  assert.equal(await panel("source-check").locator('input[name="exclude"]').inputValue(), "raw");
  for (const [name, value] of Object.entries({ props: "source", sections: "출처", reviewed: "reviewed", updated: "updated" })) await panel("source-check").locator(`input[name="${name}"]`).fill(value);
  await panel("source-check").getByRole("button", { name: "설정 저장" }).click();
  await page.waitForFunction(() => window.__notevine.getState().notes.some((n) => n.path === "출처 점검 설정.md"));
  await panel("source-check").getByRole("button", { name: "점검", exact: true }).click();
  await panel("source-check").getByText("을 찾았습니다").waitFor();
  const wrong = await items("source-check");
  console.log("sources:", wrong);
  for (const t of ["출처 없음: (출처 속성·섹션 없음)", "끊긴 참조: [[없는 원본]]", "이름이 같은 것이 2개 (가/회의록.md, 나/회의록.md): [[회의록]]", "검토(2026-01-01) 뒤 출처가 바뀜(2026-06-01): [[원본]]", '검토일 "reviewed" 없음'])
    assert(wrong.some((w) => w.includes(t)), t);
  assert(!wrong.some((w) => w.includes("표.csv")), "an attachment that is there");
  await panel("source-check").getByRole("button", { name: /끊긴 참조 1/ }).click();
  await page.waitForFunction(() => document.querySelectorAll('.plugin-panel[data-plugin="source-check"] li').length === 1);
  await panel("source-check").getByRole("button", { name: /전체/ }).click();
  await page.waitForFunction((n) => document.querySelectorAll('.plugin-panel[data-plugin="source-check"] li').length === n, wrong.length);
  await panel("source-check").getByText("을 찾았습니다").scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(SHOTS, "source-check-found.png") });
  unchanged();

  // The settings are read back after a restart.
  await page.reload();
  await page.waitForFunction(() => document.querySelector('.plugin-panel[data-plugin="source-check"] select')?.value === "위키");

  await store(() => window.__notevine.getState().setModal("settings"));
  await page.getByRole("button", { name: "플러그인", exact: true }).click();
  await page.waitForSelector(".plugin-row");
  assert.equal(await page.locator(".plugin-row .error-text").count(), 0);
  await store(() => window.__notevine.getState().setModal(null));
  for (const id of IDS) await api("setPluginGrant", id, false);
  assert.deepEqual(errors, []);
  console.log("OK");
  await browser.close();
})().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
