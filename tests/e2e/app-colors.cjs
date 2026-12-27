// 디자인 색상 플러그인(FR-EXT-02)을 실제 앱에서 확인한다.
// 개발 빌드를 --remote-debugging-port=9222로 띄운 뒤 실행. 사용: node tests/e2e/app-colors.cjs [스크린샷 폴더]
const { chromium } = require("playwright-core");
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const os = require("os");

const SHOTS = process.argv[2] || os.tmpdir();
const VAULT = path.join(os.tmpdir(), "notevine-e2e", "colors-" + Date.now());
fs.mkdirSync(path.join(VAULT, "일"), { recursive: true });
fs.writeFileSync(path.join(VAULT, "일/메모.md"), "# 회의 메모\n\n본문과 [[계획]] 링크, `코드`.\n\n> [!중요] 마감 확인\n> 금요일까지\n\n- [x] 끝난 일\n- [ ] 할 일\n");
fs.writeFileSync(path.join(VAULT, "계획.md"), "글\n");
const ID = "app-colors";

(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const page = browser.contexts()[0].pages().find((p) => /localhost:1420|tauri\.localhost/.test(p.url()));
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const api = (name, ...args) => page.evaluate(([n, a]) => window.__notevineApi[n](...a), [name, args]);
  const ready = () => page.waitForFunction((v) => window.__notevine?.getState().vault?.root === v && window.__notevine.getState().notes.length >= 2, VAULT);
  const theme = (t) => page.evaluate((x) => { const s = window.__notevine.getState(); return s.saveConfig({ ...s.config, theme: x }); }, t);
  const look = () => page.evaluate(() => { const s = getComputedStyle(document.documentElement); return Object.fromEntries(["--accent", "--bg", "--text"].map((k) => [k, s.getPropertyValue(k).trim()])); });
  const accent = (c) => page.waitForFunction((x) => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() === x, c);
  const panel = page.locator(`.plugin-panel[data-plugin="${ID}"]`);
  const press = (name) => panel.getByRole("button", { name }).click();
  const shot = (name) => page.screenshot({ path: path.join(SHOTS, `colors-${name}.png`) });

  await page.reload();
  await page.waitForSelector(".main, .start-card");
  await page.evaluate((v) => window.__notevine.getState().openVault(v), VAULT);
  await ready();
  const common = await api("pluginsFolder");
  fs.mkdirSync(path.join(common, ID), { recursive: true });
  for (const f of ["manifest.json", "main.js"]) fs.copyFileSync(path.join(__dirname, "../../plugins", ID, f), path.join(common, ID, f));
  await api("setPluginGrant", ID, true);
  await theme("light");
  await page.reload();
  await ready();
  await page.evaluate(() => window.__notevine.getState().setPanels({ rightOpen: true }));
  await page.evaluate(() => window.__notevine.getState().openNote("일/메모.md"));
  await page.locator(".rp-tab, [role=tab]", { hasText: "플러그인" }).first().click();
  await panel.getByText("직접 고르기").waitFor();
  const own = await look();
  assert.equal(own["--accent"], "#5a3a94");

  await press("파랑");
  await accent("#1d5fbf");
  await shot("blue-light");
  await press("세피아");
  await accent("#8a4b1f");
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(248, 241, 227)");
  await shot("sepia-light");
  await theme("dark");
  await accent("#d9b382");
  await shot("sepia-dark");
  await theme("light");

  // By hand; the rest stays.
  await panel.locator('input[name="light-accent"]').fill("#1f7a4d");
  await press("적용");
  await accent("#1f7a4d");
  assert.equal((await look())["--bg"], "#f8f1e3");
  // Unreadable: refused, nothing changes.
  await panel.locator('input[name="light-text"]').fill("#f8f1e3");
  await press("적용");
  await page.locator(".toast", { hasText: "읽을 수 없습니다" }).waitFor();
  assert.equal((await look())["--text"], "#3b2f24");

  // Kept over a restart, gone while the plugin is off.
  await page.reload();
  await ready();
  await accent("#1f7a4d");
  await api("setPluginGrant", ID, false);
  await page.reload();
  await ready();
  await accent("#5a3a94");
  assert.deepEqual(await look(), own);
  await api("setPluginGrant", ID, true);
  await page.reload();
  await ready();
  await accent("#1f7a4d");
  await page.locator(".rp-tab, [role=tab]", { hasText: "플러그인" }).first().click();
  await press("처음 색으로");
  await accent("#5a3a94");
  assert.deepEqual(await look(), own);
  await theme("system");
  assert.deepEqual(errors, []);
  console.log("ok");
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
