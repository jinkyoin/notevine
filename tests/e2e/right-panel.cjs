// 오른쪽 패널의 탭과 접기(FR-UI-01, SCR-02)를 실제 앱에서 확인한다: 좁은 폭에서도 탭이 한 줄에 들어가고, AI를 접으면 위쪽이 넓어진다.
// 개발 빌드를 --remote-debugging-port=9222로 띄운 뒤 실행. 사용: node tests/e2e/right-panel.cjs [스크린샷 폴더]
const { chromium } = require("playwright-core");
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const os = require("os");

const SHOTS = process.argv[2] || os.tmpdir();
fs.mkdirSync(SHOTS, { recursive: true });
const VAULT = path.join(os.tmpdir(), "notevine-e2e", "rightpanel-" + Date.now());
const put = (f, t) => {
  fs.mkdirSync(path.dirname(path.join(VAULT, f)), { recursive: true });
  fs.writeFileSync(path.join(VAULT, f), t);
};
put("일/회의.md", "---\ntype: meeting\nstatus: 진행\ntags: [업무, 계약]\ncreated: 2026-12-24\n---\n" + ["개요", "논의", "결정 사항", "후속 작업"].map((h) => `# ${h}\n\n글\n\n## ${h} 세부\n\n글\n`).join("\n"));
for (let i = 0; i < 3; i++) put(`일/메모${i}.md`, `오늘 [[회의]]에서 나온 이야기 ${i}\n`);

(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const page = browser.contexts()[0].pages().find((p) => /localhost:1420|tauri\.localhost/.test(p.url()));
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const api = (name, ...args) => page.evaluate(async ([n, a]) => (await import("/src/api.ts")).api[n](...a), [name, args]);
  const store = (fn, arg) => page.evaluate(fn, arg);
  const shot = (name) => page.locator(".rightpanel").screenshot({ path: path.join(SHOTS, `right-${name}.png`) });
  const tab = (id) => page.locator(`#right-tab-${id}`);
  const height = (sel) => page.locator(sel).evaluate((e) => e.getBoundingClientRect().height);

  await page.evaluate(() => (localStorage.removeItem("nv.rightPanel"), localStorage.setItem("nv.outline.open", "1")));
  await page.reload();
  await page.waitForSelector(".main, .start-card");
  await store((v) => window.__notevine.getState().openVault(v), VAULT);
  await page.waitForFunction((v) => window.__notevine.getState().vault?.root === v && window.__notevine.getState().notes.length === 4, VAULT);
  await api("createSamplePlugins");
  const PLUGINS = ["hello-notevine", "folder-toc", "note-check", "meeting-tasks"];
  for (const id of PLUGINS) await api("setPluginGrant", id, true);
  await page.reload();
  await page.waitForFunction((v) => window.__notevine?.getState().vault?.root === v && window.__notevine.getState().notes.length === 4, VAULT);
  await store(() => window.__notevine.getState().setPanels({ rightOpen: true }));
  await store(() => window.__notevine.getState().openNote("일/회의.md"));
  await page.waitForFunction(() => document.querySelectorAll(".plugin-panel").length === 4 && document.querySelector("#right-tab-links .count")?.textContent === "3");
  await page.waitForSelector(".outline-item");
  await page.screenshot({ path: path.join(SHOTS, "right-window.png") });

  for (const id of ["info", "links", "history", "plugins"]) {
    await tab(id).click();
    await page.waitForTimeout(150);
    assert.equal(await page.locator(".rightpanel [role=tabpanel]:visible").count(), 1);
    await shot(id);
  }
  // Folded sections, and the assistant folded to its title.
  for (const id of PLUGINS.slice(1)) await page.locator(`.plugin-panel[data-plugin="${id}"] .fold-title button`).click();
  const before = await height(".info-scroll:not([hidden])");
  await page.locator(".ai-dock .fold-title button").click();
  assert((await height(".info-scroll:not([hidden])")) > before + 150, "the tab grows");
  assert((await height(".ai-dock")) < 50, "only the title is left");
  await shot("folded");
  await page.keyboard.press("Control+j");
  await page.waitForFunction(() => !document.querySelector(".ai-dock.folded"));

  // The narrowest panel: every tab on one line, none cut.
  const right = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--right-w"));
  await page.evaluate(() => document.documentElement.style.setProperty("--right-w", "240px"));
  await page.waitForTimeout(150);
  const cut = await page.locator(".rightpanel .side-tabs button").evaluateAll((els) => els.filter((e) => e.scrollWidth > e.clientWidth || e.offsetHeight > 40).map((e) => e.textContent));
  await shot("narrow");
  assert.deepEqual(cut, []);
  await page.evaluate((w) => document.documentElement.style.setProperty("--right-w", w), right);

  // Kept after a restart.
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#right-tab-plugins[aria-selected="true"]'));
  assert.equal(await page.locator('.plugin-panel[data-plugin="note-check"] .fold-body').isVisible(), false);
  for (const id of PLUGINS) await api("setPluginGrant", id, false);
  await page.evaluate(() => localStorage.removeItem("nv.rightPanel"));
  assert.deepEqual(errors, []);
  console.log("OK");
  await browser.close();
})().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
