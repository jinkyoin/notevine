// 노트 폴더 막대의 두 글자 이름·보기 단추(FR-VLT-07, FR-UI-08)와 웹에서 가져오기 메뉴(FR-ATT-03·06). 네트워크 접속 없음.
// 개발 모드(디버깅 포트 9222)로 띄운 앱에 붙는다. [스크린샷 폴더]를 주면 화면을 남긴다. 노트 3,000개로 전체 표·보드 시간도 잰다.
const { chromium } = require("playwright-core");
const path = require("path");
const fs = require("fs");
const os = require("os");

const TOP = path.join(os.tmpdir(), "notevine-e2e", "rail-views-" + Date.now());
const SHOTS = process.argv[2];
const NAMES = ["회사 노트", "개인 공부", "WM Works", "📘 기록", "가", "2026 제안서", "7", "여덟 번째", "아홉 번째", "열 번째", "열한 번째", "열두 번째"];
const LABELS = ["회사", "개인", "WM", "📘기", "가", "20", "7", "여덟", "아홉", "열번", "열한", "열두"];
const MANY = 3000;
const dir = (n) => path.join(TOP, n);
for (const n of NAMES) {
  fs.mkdirSync(path.join(dir(n), "업무"), { recursive: true });
  fs.writeFileSync(path.join(dir(n), "메모.md"), "# 메모\n\n그림 없는 노트\n");
  fs.writeFileSync(path.join(dir(n), "업무", "회의.md"), "---\nstatus: 진행\n---\n# 회의\n");
}
for (let i = 0; i < MANY; i++) {
  const s = ["진행", "완료", "대기"][i % 3];
  fs.writeFileSync(path.join(dir(NAMES[0]), "업무", `노트 ${i}.md`), `---\nstatus: ${s}\ndate: 2026-12-${String((i % 28) + 1).padStart(2, "0")}\ntags: [업무]\n---\n# 노트 ${i}\n`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const page = browser.contexts()[0].pages().find((p) => p.url().includes("localhost:1420"));
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const st = (fn, arg) => page.evaluate(fn, arg);
  const invoke = (cmd, args) => st(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [cmd, args]);
  const shot = async (name) => SHOTS && (await page.screenshot({ path: path.join(SHOTS, name + ".png") }));
  let failed = 0;
  const ok = (cond, what) => {
    if (!cond) failed++;
    console.log((cond ? "ok - " : "FAIL - ") + what);
  };
  const tabs = () => st(() => window.__notevine.getState().viewTabs);

  const kept = await invoke("rail_list", {});
  for (const e of kept?.entries ?? []) await invoke("rail_remove", { path: e.path });
  try {
    for (const n of NAMES) await invoke("rail_add", { path: dir(n), name: n });
    await invoke("rail_set_active", { path: dir(NAMES[0]) });
    await page.reload();
    await page.waitForSelector(".rail-btn.on");
    await page.waitForFunction((n) => window.__notevine.getState().notes.length >= n, MANY, { timeout: 60000 });

    const got = await st(() => [...document.querySelectorAll(".rail-btn:not(.add)")].map((b) => [b.textContent, b.scrollWidth <= b.clientWidth]));
    ok(JSON.stringify(got.map((g) => g[0])) === JSON.stringify(LABELS), "앞 두 글자: " + got.map((g) => g[0]).join(" "));
    ok(got.every((g) => g[1]), "글자가 단추를 넘치지 않음");

    await st(() => (document.querySelector(".rail-list").scrollTop = 9999));
    ok(await st(() => document.querySelector(".rail-view").getBoundingClientRect().top >= 0), "폴더 목록을 끝까지 내려도 보기 단추가 보임");
    await st(() => (document.querySelector(".rail-list").scrollTop = 0));

    // From the click to the painted rows, median of 3 (the first is a warm-up).
    const time = async (label, sel, count) => {
      const took = [];
      for (let i = 0; i < 4; i++) {
        await st(() => window.__notevine.getState().setTableView(null));
        await sleep(150);
        took.push(
          await st(
            ([l, s, n]) =>
              new Promise((done, fail) => {
                const t0 = performance.now();
                [...document.querySelectorAll(".rail-view")].find((b) => b.textContent === l).click();
                const look = () => {
                  if (document.querySelectorAll(s).length >= n) return requestAnimationFrame(() => setTimeout(() => done(performance.now() - t0)));
                  if (performance.now() - t0 > 10000) return fail(new Error("timeout " + l));
                  requestAnimationFrame(look);
                };
                look();
              }),
            [label, sel, count],
          ),
        );
      }
      const [first, ...rest] = took;
      console.log(`time - ${label}: 첫 번째 ${Math.round(first)}ms, 이후 중앙값 ${Math.round(rest.sort((a, b) => a - b)[1])}ms`);
    };
    await time("표", ".folder-table tbody tr", 300);
    ok((await st(() => document.querySelectorAll(".folder-table tbody tr").length)) === 300, "표는 처음에 300줄만 그림");
    await page.click(".show-more");
    ok((await st(() => document.querySelectorAll(".folder-table tbody tr").length)) === 600, "더 보기로 300줄 더");
    await shot("table");
    await time("보드", ".board-col .card", 300);
    ok((await tabs()).length === 1 && (await tabs())[0].mode === "board", "전체 보기 탭은 하나");
    await page.click('.rail-view:has-text("캘린더")');
    ok((await tabs()).length === 1 && (await tabs())[0].mode === "calendar", "전체 보기에서 누르면 탭의 방식만 바뀜");
    ok((await page.textContent('.rail-view[aria-pressed="true"]')) === "캘린더", "보이는 방식이 강조됨");
    await shot("calendar");

    await page.click(".web-menu > button");
    ok(await page.isDisabled('.web-menu [role=menuitem]:has-text("웹 그림")'), "보기가 화면에 있으면 그림 받기 꺼짐");
    await page.keyboard.press("Escape");
    ok(!(await page.$(".web-menu .menu")) && (await tabs()).length === 1, "Esc는 메뉴만 닫음");

    await st(() => window.__notevine.getState().openNote("메모.md"));
    await page.waitForSelector(".cm-content, .note-view");
    await page.click(".web-menu > button");
    await shot("web-menu");
    await page.click('.web-menu [role=menuitem]:has-text("웹 그림")');
    await page.waitForSelector("text=그림 주소를 노트에 붙여 넣으면");
    ok(true, "받을 그림이 없으면 방법을 알림");
    await page.click(".web-menu > button");
    await page.click('.web-menu [role=menuitem]:has-text("클립")');
    ok(!!(await page.waitForSelector(".web-clip")), "웹 페이지 클립 창이 열림");
    await page.keyboard.press("Escape");

    // The narrowest window, English, dark: nothing in the top bar may be pushed out or overlap.
    const fits = () =>
      st(() => {
        const r = [...document.querySelector(".topbar").children].map((e) => e.getBoundingClientRect()).filter((x) => x.width);
        return r.every((x, i) => x.right <= innerWidth + 1 && (!i || x.left >= r[i - 1].right - 1));
      });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 960, height: 640, deviceScaleFactor: 0, mobile: false });
    await sleep(300);
    ok(await fits(), "창 폭 960px에서 상단바가 겹치지 않음");
    await shot("narrow");
    await st(() => localStorage.setItem("notevine.lang", "en"));
    await page.reload();
    await page.waitForSelector(".rail-btn.on");
    await st(() => (document.documentElement.dataset.theme = "dark"));
    await page.click(".web-menu > button");
    await sleep(300);
    ok(await fits(), "영어 화면 960px에서도 겹치지 않음");
    ok(await st(() => [...document.querySelectorAll(".rail-view")].every((b) => b.scrollWidth <= b.clientWidth)), "영어 보기 이름이 단추를 넘치지 않음");
    await shot("dark-en");
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    ok(!errors.length, "화면 오류 없음 " + errors.join(" | "));
  } finally {
    await st(() => localStorage.removeItem("notevine.lang"));
    for (const n of NAMES) await invoke("rail_remove", { path: dir(n) });
    for (const e of kept?.entries ?? []) await invoke("rail_add", { path: e.path, name: e.name });
    if (kept?.active) await invoke("rail_set_active", { path: kept.active });
    await browser.close();
  }
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error("FAIL -", e);
  process.exit(1);
});
