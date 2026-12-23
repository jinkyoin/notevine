// 그래프를 보며 파일 트리에서 폴더를 누르면 그 폴더의 노트가 강조되는지(FR-UI-05) 실제 앱에서 확인한다.
// 개발 빌드를 --remote-debugging-port=9222로 띄운 뒤 실행. 사용: node tests/e2e/graph-focus.cjs [스크린샷 폴더]
const { chromium } = require("playwright-core");
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const os = require("os");

const SHOTS = process.argv[2] || os.tmpdir();
fs.mkdirSync(SHOTS, { recursive: true });
const VAULT = path.join(os.tmpdir(), "notevine-e2e", "graphfocus-" + Date.now());
const put = (f, t) => {
  fs.mkdirSync(path.dirname(path.join(VAULT, f)), { recursive: true });
  fs.writeFileSync(path.join(VAULT, f), t);
};
for (let i = 0; i < 12; i++) put(`자료/자료${i}.md`, `[[자료${(i + 1) % 12}]]\n`);
put("업무/회의.md", "[[계약]] [[자료3]]\n");
put("업무/하위/계약.md", "계약\n");
fs.mkdirSync(path.join(VAULT, "빈폴더"));

(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const page = browser.contexts()[0].pages().find((p) => /localhost:1420|tauri\.localhost/.test(p.url()));
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.reload();
  await page.waitForSelector(".main, .start-card");
  await page.evaluate((v) => window.__notevine.getState().openVault(v), VAULT);
  await page.waitForFunction((v) => window.__notevine.getState().vault?.root === v && window.__notevine.getState().notes.length === 14, VAULT);
  await page.evaluate(() => window.__notevine.getState().setTableView("", "graph"));
  await page.waitForFunction(() => document.querySelectorAll(".graph-node").length === 14);
  const row = (name) => page.locator(".tree-row.folder", { hasText: name }).first();
  const lit = () => page.locator(".graph-node.lit title").allTextContents();

  // Picked while the layout is still moving: framed again once it settles.
  await row("업무").click();
  await page.waitForSelector(".graph-focus");
  await page.waitForTimeout(3000);
  assert.deepEqual((await lit()).sort(), ["업무/하위/계약.md", "업무/회의.md"].sort());
  assert.equal(await page.locator(".graph-node.dim").count(), 12);
  assert.match(await page.locator(".graph-focus").innerText(), /업무 · 노트 2개/);
  const box = await page.locator(".graph-canvas").boundingBox();
  for (const c of await page.locator(".graph-node.lit circle").all()) {
    const b = await c.boundingBox();
    assert(b.x > box.x && b.y > box.y && b.x + b.width < box.x + box.width && b.y + b.height < box.y + box.height, "in view");
  }
  await page.screenshot({ path: path.join(SHOTS, "graph-focus.png") });

  // Dragging the picture keeps it; a click on an empty spot clears it.
  const empty = [box.x + 8, box.y + box.height - 8];
  await page.mouse.move(...empty);
  await page.mouse.down();
  await page.mouse.move(empty[0] + 60, empty[1] - 40, { steps: 5 });
  await page.mouse.up();
  assert.equal(await page.locator(".graph-focus").count(), 1, "kept after a drag");
  await page.mouse.click(...empty);
  await page.waitForSelector(".graph-focus", { state: "detached" });
  assert.equal(await page.locator(".graph-node.dim").count(), 0);

  await row("빈폴더").click();
  await page.waitForSelector(".toast");
  assert.match(await page.locator(".toast").last().innerText(), /빈폴더/);
  await row("자료").click();
  await page.waitForFunction(() => /노트 12개/.test(document.querySelector(".graph-focus")?.textContent ?? ""));
  await page.locator(".graph-focus").click();
  await page.waitForSelector(".graph-focus", { state: "detached" });
  assert.deepEqual(errors, []);
  console.log("OK");
  await browser.close();
})().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
