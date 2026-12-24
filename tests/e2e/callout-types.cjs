// 강조 상자 종류 더하기(FR-EDT-09): [!] 메뉴에서 종류를 더해 쓰고, 고치고, 지운다. 노트의 글은 그대로인지 본다.
// 개발 빌드를 --remote-debugging-port=9222로 띄운 뒤 실행. 사용: node tests/e2e/callout-types.cjs [스크린샷 폴더]
const { chromium } = require("playwright-core");
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const os = require("os");

const SHOTS = process.argv[2] || os.tmpdir();
const VAULT = path.join(os.tmpdir(), "notevine-e2e", "callout-types-" + Date.now());
fs.mkdirSync(VAULT, { recursive: true });
const NOTE = "# 메모\n\n> [!할 일] 먼저 쓴 것\n> 가\n\n> [!주의]\n> 나\n\n";
fs.writeFileSync(path.join(VAULT, "메모.md"), NOTE);
const read = () => fs.readFileSync(path.join(VAULT, "메모.md"), "utf8").replace(/\r\n/g, "\n");
const config = () => JSON.parse(fs.readFileSync(path.join(VAULT, ".app/config.json"), "utf8")).callout_types;

(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const page = browser.contexts()[0].pages().find((p) => /localhost:1420|tauri\.localhost/.test(p.url()));
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.reload();
  await page.waitForSelector(".main, .start-card");
  const openVault = async () => {
    await page.evaluate((v) => window.__notevine.getState().openVault(v), VAULT);
    await page.waitForFunction((v) => window.__notevine.getState().vault?.root === v && window.__notevine.getState().notes.length >= 1, VAULT);
    await page.evaluate(() => window.__notevine.getState().openNote("메모.md"));
    await page.waitForFunction(() => window.__notevine.getState().openPath === "메모.md" && !!window.__notevine.getState().editorApi);
  };
  await openVault();
  const menu = () => page.click('.format-bar [aria-label="강조 상자"]');
  const dialog = page.getByRole("dialog");
  const box = (cls) => page.locator(`.cm-line.cm-callout-head.cm-callout-${cls}`);
  const color = (loc) => loc.first().evaluate((el) => getComputedStyle(el).borderLeftColor);

  // 1) Added: the box written before is drawn in its color at once, and the menu puts new ones in.
  await box("note").first().waitFor();
  await page.click(".cm-content");
  await page.keyboard.press("Control+End");
  await menu();
  await page.getByRole("menuitem", { name: "종류 추가" }).click();
  await dialog.locator('input[name="name"]').fill("할 일");
  await dialog.locator('input[name="icon"]').fill("✔");
  await dialog.getByRole("button", { name: "초록", exact: true }).click();
  await page.screenshot({ path: path.join(SHOTS, "callout-type-dialog.png") });
  await page.keyboard.press("Enter"); // on the color: picks it, does not send the form
  await dialog.getByRole("button", { name: "추가", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(config(), [{ name: "할 일", icon: "✔", color: "#2f9e44" }]);
  await box("c-2f9e44").first().waitFor();
  assert.equal(await color(box("c-2f9e44")), "rgb(47, 158, 68)");
  assert.equal(await box("c-2f9e44").first().locator(".callout-icon").innerText(), "✔", "the icon is drawn again too");
  await menu();
  await page.screenshot({ path: path.join(SHOTS, "callout-type-menu.png") });
  await page.locator(".fb-callout-own .fb-callout").first().click();
  await page.keyboard.type("보고서");
  await page.keyboard.press("Control+s");
  await page.waitForTimeout(800);
  const used = NOTE + "> [!할 일]\n> 보고서";
  assert.equal(read().trimEnd(), used);

  // 2) Read mode, and after the note folder is opened again.
  await page.reload();
  await page.waitForFunction((v) => window.__notevine?.getState().vault?.root === v && window.__notevine.getState().openPath === "메모.md" && !!window.__notevine.getState().editorApi, VAULT);
  await page.evaluate(() => window.__notevine.getState().setReadMode(true));
  const own = page.locator(".note-view .callout-c-2f9e44");
  await own.first().waitFor();
  assert.deepEqual(await own.locator(".callout-title").allInnerTexts().then((t) => t.map((s) => s.replace(/\s+/g, " ").trim())), ["✔먼저 쓴 것", "✔할 일"]);
  assert.equal(await own.first().evaluate((el) => getComputedStyle(el).borderLeftColor), "rgb(47, 158, 68)");
  await page.screenshot({ path: path.join(SHOTS, "callout-type-read.png") });
  await page.evaluate(() => window.__notevine.getState().setReadMode(false));

  // 3) Another color, then gone: the note's text never changes.
  const edit = async () => {
    await menu();
    await page.getByRole("menuitem", { name: '"할 일" 종류 고치기' }).click();
  };
  await edit();
  await dialog.getByRole("button", { name: "분홍", exact: true }).click();
  await dialog.getByRole("button", { name: "저장", exact: true }).click();
  await box("c-d6336c").first().waitFor();
  await edit();
  await dialog.getByRole("button", { name: "지우기", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "지우기", exact: true }).click();
  await box("note").nth(1).waitFor();
  assert.deepEqual(config(), []);
  await page.evaluate(() => window.__notevine.getState().flushEditor());
  assert.equal(read().trimEnd(), used);
  assert.deepEqual(errors, []);
  console.log("OK");
  await browser.close();
})().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
