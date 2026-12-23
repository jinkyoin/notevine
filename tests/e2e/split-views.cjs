// 나란히 보기(FR-EDT-07)의 좁은 왼쪽 칸에서 폴더 보기(FR-PRS-08)가 잘리지 않는지 실제 앱에서 확인한다.
// 개발 빌드를 --remote-debugging-port=9222로 띄운 뒤 실행. 사용: node tests/e2e/split-views.cjs [스크린샷 폴더]
const { chromium } = require("playwright-core");
const path = require("path");
const fs = require("fs");
const os = require("os");

const SHOTS = process.argv[2] || os.tmpdir();
const DIR = path.join(os.tmpdir(), "notevine-e2e", "splitviews-" + Date.now());
const FOLDER = "2026년 하반기 업무 자료 모음과 회의";
fs.mkdirSync(path.join(DIR, FOLDER), { recursive: true });
["아이디어", "검토", "진행", "완료", "보류"].forEach((s, i) =>
  fs.writeFileSync(path.join(DIR, FOLDER, `노트${i}.md`), `---\nstatus: ${s}\ndate: 2026-12-1${i}\n---\n본문\n`),
);

(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const page = browser.contexts()[0].pages().find((p) => /localhost:1420|tauri\.localhost/.test(p.url()));
  page.setDefaultTimeout(15000);
  await page.reload();
  await page.waitForSelector(".main, .start-card");
  await page.evaluate((d) => window.__notevine.getState().openVault(d), DIR);
  await page.waitForFunction(() => window.__notevine.getState().notes.length >= 5);
  let failed = 0;
  const ok = (cond, what) => {
    if (!cond) failed++;
    console.log((cond ? "ok - " : "FAIL - ") + what);
  };
  const cdp = await page.context().newCDPSession(page);
  for (const width of [1100, 1366, 1920]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: false });
    for (const split of [true, false]) {
      for (const mode of ["board", "calendar", "table", "graph"]) {
        await page.evaluate(([f, m]) => window.__notevine.getState().setTableView(f, m, { replace: true }), [FOLDER, mode]);
        await page.waitForSelector({ board: ".board-col", calendar: ".cal-grid", table: ".folder-table td", graph: ".graph" }[mode]);
        await page.evaluate(([s, p]) => (s ? window.__notevine.getState().openSplit(p) : window.__notevine.getState().closeSplit()), [split, `${FOLDER}/노트0.md`]);
        await page.waitForSelector(".split-pane", { state: split ? "attached" : "detached" });
        await page.waitForTimeout(150);
        // Controls and columns that stick out of the left pane, so the right pane or the window edge hides them.
        const r = await page.evaluate((wideBoard) => {
          const left = document.querySelector(".center > .pane");
          const pane = left.getBoundingClientRect();
          const sel = ".folder-table-head > *, .folder-table-tools > *, .fb-mode button, .board-bar > *, .board-col, .cal-day, .graph > *:not(.graph-canvas) > *";
          const out = [...left.querySelectorAll(sel)].filter((e) => {
            const b = e.getBoundingClientRect();
            // A wide board scrolls sideways, as before.
            if (wideBoard && e.matches(".board-col")) return false;
            return b.width && (b.right > pane.right + 1 || b.left < pane.left - 1);
          });
          return { pane: Math.round(pane.width), out: out.map((e) => `${e.className || e.tagName}:${(e.textContent || "").slice(0, 8)}`) };
        }, mode === "board" && !split);
        ok(!r.out.length, `창 ${width} ${split ? "나란히" : "혼자"} ${mode} (칸 ${r.pane}px)${r.out.length ? " 가려짐: " + r.out.join(", ") : ""}`);
        if (split || mode === "board") await page.screenshot({ path: path.join(SHOTS, `split-${width}-${split ? "two" : "one"}-${mode}.png`) });
      }
    }
  }
  // Dragging a card between the stacked columns still changes the note, also in the right pane.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 800, deviceScaleFactor: 1, mobile: false });
  await page.evaluate((f) => window.__notevine.getState().setTableView(f, "board", { replace: true }), FOLDER);
  await page.evaluate((p) => window.__notevine.getState().openSplit(p), `${FOLDER}/노트0.md`);
  await page.waitForSelector(".split-pane .cm-content");
  await page.locator(".board-col .card", { hasText: "노트0" }).dragTo(page.locator(".board-col", { hasText: "완료" }));
  await page.locator(".board-col", { hasText: "완료" }).locator(".card", { hasText: "노트0" }).waitFor();
  await page.locator(".split-pane .cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("more");
  await page.keyboard.press("Control+s");
  await page.waitForTimeout(500);
  const text = fs.readFileSync(path.join(DIR, FOLDER, "노트0.md"), "utf8");
  ok(/status: 완료/.test(text) && text.includes("more"), "카드를 끌어 바꾼 속성이 오른쪽 창에서 이어 쓰고 저장해도 남음");
  await cdp.send("Emulation.clearDeviceMetricsOverride");
  await browser.close();
  console.log(failed ? `${failed} FAILED` : "OK");
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
