// 연결 후보 모아 보기(SCR-32, FR-LNK-10), 공통 플러그인과 폴더 목차(FR-EXT-02)를 실제 앱에서 확인한다.
// 개발 빌드를 --remote-debugging-port=9222로 띄운 뒤 실행. 사용: node tests/e2e/link-candidates.cjs [스크린샷 폴더]
const { chromium } = require("playwright-core");
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const os = require("os");

const SHOTS = process.argv[2] || os.tmpdir();
const BASE = path.join(os.tmpdir(), "notevine-e2e", "linkcands-" + Date.now());
const [A, B] = ["A", "B"].map((n) => path.join(BASE, n));
const files = {
  "업무/KYWA.md": "# KYWA\n",
  "업무/회의.md": "회의록은 KYWA와 LX홀딩스에 보냄\n둘째 줄 KYWA\n",
  "업무/LX홀딩스.md": "# LX\n",
  "업무/가/회의록.md": "가\n",
  "업무/나/회의록.md": "나\n",
  "밖.md": "KYWA는 밖에도 있다\n",
};
for (const [f, t] of Object.entries(files)) {
  fs.mkdirSync(path.dirname(path.join(A, f)), { recursive: true });
  fs.writeFileSync(path.join(A, f), t);
}
fs.writeFileSync(path.join(A, "업무/견적서.xlsx"), "x");
fs.mkdirSync(B, { recursive: true });
fs.writeFileSync(path.join(B, "b.md"), "b\n");
const read = (f) => fs.readFileSync(path.join(A, f), "utf8");

(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const page = browser.contexts()[0].pages().find((p) => /localhost:1420|tauri\.localhost/.test(p.url()));
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.reload();
  await page.waitForSelector(".main, .start-card");
  const open = async (v, n) => {
    await page.evaluate((x) => window.__notevine.getState().openVault(x), v);
    await page.waitForFunction(([x, k]) => window.__notevine.getState().vault?.root === x && window.__notevine.getState().notes.length >= k, [v, n]);
  };
  const api = (name, ...args) => page.evaluate(([n, a]) => window.__notevineApi[n](...a), [name, args]);
  const store = (fn, arg) => page.evaluate(fn, arg);
  await open(A, 6);

  // The open note is linked in its editor, the rest on disk.
  await store(() => window.__notevine.getState().openNote("업무/회의.md"));
  await page.waitForSelector(".cm-content");
  await store(() => window.__notevine.getState().setTableView("업무", "graph"));
  await page.getByRole("button", { name: "연결 후보 모아 보기" }).click();
  await page.waitForSelector(".lc-group");
  assert.equal(await page.locator(".link-cands .btn.primary").innerText(), "고른 3곳 링크로 바꾸기");
  assert.equal(await page.locator(".lc-place", { hasText: "밖" }).count(), 0, "outside the folder");
  await page.locator(".lc-target").selectOption("업무/나/회의록.md");
  await page.locator(".lc-group", { has: page.locator(".lc-target") }).locator(".lc-head input").check();
  await page.screenshot({ path: path.join(SHOTS, "link-candidates.png") });
  await page.locator(".link-cands .btn.primary").click();
  await page.waitForFunction(() => /링크로 바꿀 곳이 없습니다/.test(document.querySelector(".lc-list")?.textContent ?? ""));
  await page.keyboard.press("Escape");
  await page.waitForSelector(".link-cands", { state: "detached" });
  assert.equal(await store(() => window.__notevine.getState().tableView), "업무", "Esc closed only the dialog");
  assert.equal(read("업무/회의.md"), "[[업무/나/회의록|회의록]]은 [[KYWA]]와 [[LX홀딩스]]에 보냄\n둘째 줄 [[KYWA]]\n");
  assert.equal(read("밖.md"), files["밖.md"]);
  await store(() => window.__notevine.getState().setTableView(null));

  // Installed once, listed in both folders, on only where it was turned on.
  await api("createSamplePlugins");
  // Files already installed are kept: a run after a change needs the repository's own.
  const common = await api("pluginsFolder");
  for (const f of ["manifest.json", "main.js"]) fs.copyFileSync(path.join(__dirname, "../../plugins/folder-toc", f), path.join(common, "folder-toc", f));
  await api("setPluginGrant", "folder-toc", true);
  const state = async () => (await api("listPlugins")).filter((p) => p.id === "folder-toc").map((p) => [p.common, !!p.granted])[0];
  assert.deepEqual(await state(), [true, true]);
  assert(!fs.existsSync(path.join(A, ".app", "plugins")), "nothing in the note folder");
  await open(B, 1);
  assert.deepEqual(await state(), [true, false]);
  await open(A, 6);
  await store(() => window.__notevine.getState().openNote("업무/KYWA.md"));
  const panel = page.locator('.plugin-panel[data-plugin="folder-toc"]');
  await page.locator("#right-tab-plugins").click();
  await panel.locator("select").waitFor();
  // A folder clicked in the tree is selected in the panel, also after the box was changed by hand.
  const shows = (v) => page.waitForFunction((x) => document.querySelector('.plugin-panel[data-plugin="folder-toc"] select')?.value === x, v);
  const row = (name) => page.locator(".tree-row.folder", { hasText: new RegExp(`^${name}\\d*$`) });
  await shows("업무");
  await row("가").click();
  await shows("업무/가");
  await panel.locator("select").selectOption("");
  await row("가").click();
  await shows("업무/가");
  await row("나").click({ button: "right" });
  await shows("업무/나");
  // The plugin's entry in the folder's menu makes the note in that folder.
  await page.screenshot({ path: path.join(SHOTS, "folder-menu.png") });
  await page.locator("li", { hasText: /^목차 만들기·고치기$/ }).click();
  await page.waitForFunction(() => window.__notevine.getState().notes.some((n) => n.path === "업무/나/나 목차.md"));
  assert(read("업무/나/나 목차.md").includes("[[업무/나/회의록|회의록]]"));
  await panel.locator("select").selectOption("업무");
  await panel.getByRole("button", { name: "목차 만들기·고치기" }).click();
  await page.waitForFunction(() => window.__notevine.getState().notes.some((n) => n.path === "업무/업무 목차.md"));
  console.log(read("업무/업무 목차.md"));
  assert(read("업무/업무 목차.md").includes("- [[업무/견적서.xlsx|견적서.xlsx]]"), "other files are linked too");
  assert.equal(await api("resolveAttachment", "업무/견적서.xlsx", "업무/업무 목차.md"), "업무/견적서.xlsx");
  await page.screenshot({ path: path.join(SHOTS, "folder-toc.png") });
  const graph = await api("linkGraph", "업무");
  console.log("graph:", JSON.stringify(graph).slice(0, 700));
  await store(() => window.__notevine.getState().setModal("settings"));
  await page.getByRole("button", { name: "플러그인", exact: true }).click();
  await page.waitForSelector(".plugin-row");
  await page.screenshot({ path: path.join(SHOTS, "plugin-common.png") });
  await store(() => window.__notevine.getState().setModal(null));
  await api("setPluginGrant", "folder-toc", false);
  assert.deepEqual(errors, []);
  console.log("OK");
  await browser.close();
})().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
