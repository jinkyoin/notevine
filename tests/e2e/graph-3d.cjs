// 그래프의 3D·2D 전환, 돌리기, 폴더 색과 그리는 속도(FR-UI-05)를 실제 앱에서 확인한다.
// 개발 빌드를 --remote-debugging-port=9222로 띄운 뒤 실행. 사용: node tests/e2e/graph-3d.cjs [스크린샷 폴더] [노트 수]
const { chromium } = require("playwright-core");
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const os = require("os");

const SHOTS = process.argv[2] || os.tmpdir();
const COUNT = Number(process.argv[3] || 150);
fs.mkdirSync(SHOTS, { recursive: true });
const VAULT = path.join(os.tmpdir(), "notevine-e2e", `graph3d-${COUNT}-${Date.now()}`);
const FOLDERS = ["10.프로젝트", "20.영역", "30.자료", "40.보관", "50.일지"];
const folderOf = (i) => FOLDERS[i % FOLDERS.length];
for (const f of FOLDERS) fs.mkdirSync(path.join(VAULT, f), { recursive: true });
for (let i = 0; i < COUNT; i++) {
  // Mostly links to a hub in the same folder, now and then to another folder.
  const links = [i % 25, i % 7 === 0 ? (i * 3 + 1) % COUNT : null].filter((t) => t !== null && t !== i);
  fs.writeFileSync(path.join(VAULT, folderOf(i), `노트${i}.md`), i % 11 === 10 ? "링크 없음\n" : links.map((t) => `[[노트${t}]]`).join(" ") + "\n");
}

(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const page = browser.contexts()[0].pages().find((p) => /localhost:1420|tauri\.localhost/.test(p.url()));
  page.setDefaultTimeout(30000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.evaluate(() => localStorage.removeItem("notevine.graph.flat"));
  await page.reload();
  await page.waitForSelector(".main, .start-card");
  await page.evaluate((v) => window.__notevine.getState().openVault(v), VAULT);
  await page.waitForFunction(([v, n]) => window.__notevine.getState().vault?.root === v && window.__notevine.getState().notes.length === n, [VAULT, COUNT]);
  await page.evaluate(() => window.__notevine.getState().setTableView("", "graph"));
  await page.waitForFunction((n) => document.querySelectorAll(".graph-node").length === n, COUNT);
  const spots = () => page.evaluate(() => [...document.querySelectorAll(".graph-node")].map((g) => g.querySelector("title").textContent + g.getAttribute("transform")).sort().join());
  const settled = async () => {
    for (let last = "", now = await spots(); now !== last; now = await spots()) {
      last = now;
      await page.waitForTimeout(500);
    }
  };
  const t0 = Date.now();
  await settled();
  console.log(`배치 끝: ${Date.now() - t0}ms`);
  const shot = (name) => page.screenshot({ path: path.join(SHOTS, `graph-${name}-${COUNT}.png`) });
  await shot("3d");
  assert.equal(await page.locator(".graph-legend li").count(), FOLDERS.length);

  const box = await page.locator(".graph-canvas").boundingBox();
  const empty = [box.x + box.width - 12, box.y + box.height - 12];
  const drag = async (button) => {
    await page.mouse.move(...empty);
    await page.mouse.down({ button });
    await page.mouse.move(empty[0] - 200, empty[1] - 60, { steps: 40 });
    await page.mouse.up({ button });
  };
  let before = await spots();
  await page.evaluate(() => {
    const f = (window.__frames = []);
    let last = performance.now();
    const run = (t) => (f.push(t - last), (last = t), window.__frames && requestAnimationFrame(run));
    requestAnimationFrame(run);
  });
  await drag("left");
  const frames = await page.evaluate(() => {
    const f = window.__frames.slice(2);
    window.__frames = null;
    return f.sort((a, b) => a - b);
  });
  console.log(`돌리는 동안 한 장면: 중간 ${frames[frames.length >> 1].toFixed(0)}ms, 최대 ${frames.at(-1).toFixed(0)}ms (${frames.length}장)`);
  assert.notEqual(await spots(), before, "left drag turns");
  await shot("3d-turned");
  before = await spots();
  await drag("right");
  assert.equal(await spots(), before, "right drag only moves");
  await page.locator(".btn", { hasText: "화면에 맞추기" }).click();

  // The dot on top at its own center opens.
  const dot = await page.evaluate(() => {
    for (const c of [...document.querySelectorAll(".graph-node circle")].reverse()) {
      const b = c.getBoundingClientRect();
      const [x, y] = [b.x + b.width / 2, b.y + b.height / 2];
      if (document.elementFromPoint(x, y) === c) return { x, y, path: c.textContent };
    }
  });
  await page.mouse.move(dot.x, dot.y);
  await page.waitForFunction((p) => [...document.querySelectorAll(".graph-node.lit title")].some((t) => t.textContent === p), dot.path);
  await shot("3d-hover");

  await page.locator(".graph .fb-mode button", { hasText: "2D" }).click();
  await settled();
  await shot("2d");
  await page.locator(".graph .fb-mode button", { hasText: "3D" }).click();
  await settled();
  const theme = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await page.waitForTimeout(300);
  await shot("3d-dark");
  await page.evaluate((t) => (t ? document.documentElement.setAttribute("data-theme", t) : document.documentElement.removeAttribute("data-theme")), theme);

  const top = await page.evaluate(() => {
    const c = [...document.querySelectorAll(".graph-node circle")].at(-1);
    const b = c.getBoundingClientRect();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2, path: c.textContent };
  });
  await page.mouse.click(top.x, top.y);
  await page.waitForFunction((p) => window.__notevine.getState().openPath === p, top.path);
  assert.deepEqual(errors, []);
  console.log("OK");
  await browser.close();
})().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
