// 웹 클립의 그림(FR-ATT-03)과 이미 웹 주소로 남은 그림 모두 받기(FR-ATT-06)가 실제 앱에서 되는지 본다.
// 앱의 CSP가 걸린 창이어야 드러나는 문제(상대 주소가 앱 주소로 바뀜)라서 단위 테스트만으로는 모자란다.
// 사용: node tests/e2e/web-clip-images.cjs <페이지 주소>…   (개발 앱 9222. 그 페이지에 실제로 접속한다)
const { chromium } = require("playwright-core");
const path = require("path");
const fs = require("fs");
const os = require("os");

const URLS = process.argv.slice(2);
if (!URLS.length) {
  console.error("페이지 주소를 하나 이상 주세요");
  process.exit(1);
}
const VAULT = path.join(os.tmpdir(), "notevine-e2e", "clip-images-" + Date.now());
fs.mkdirSync(VAULT, { recursive: true });
fs.writeFileSync(path.join(VAULT, "시작.md"), "# 시작\n");
const WEB = /!\[[^\n]*?\]\((https?:[^\s)]+)[^)]*\)/g;
const EMBED = /!\[\[([^\]|\n]+)[^\]\n]*\]\]/g;

(async () => {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const page = browser.contexts()[0].pages().find((p) => p.url().includes("localhost:1420"));
  let failed = 0;
  const ok = (cond, what) => {
    if (!cond) failed++;
    console.log((cond ? "ok - " : "FAIL - ") + what);
  };
  const st = (fn, arg) => page.evaluate(fn, arg);
  const read = (note) => fs.readFileSync(path.join(VAULT, note), "utf8");
  // Scrolls through the note so every embed is drawn; the names of pictures that really show.
  const shown = async (want) => {
    const seen = new Set();
    await st(() => (document.querySelector(".editor").scrollTop = 0));
    for (let i = 0; i < 80 && seen.size < want; i++) {
      await page.waitForTimeout(150);
      for (const s of await st(() => [...document.querySelectorAll("img.cm-embed-img")].filter((g) => g.complete && g.naturalWidth > 1).map((g) => g.src))) seen.add(s);
      await st(() => (document.querySelector(".editor").scrollTop += 500));
    }
    return seen.size;
  };
  try {
    await page.waitForSelector(".main, .start-card", { timeout: 30000 });
    await st((v) => window.__notevine.getState().openVault(v), VAULT);
    await page.waitForFunction(() => window.__notevine.getState().notes.length >= 1);
    for (const url of URLS) {
      await st(() => {
        const s = window.__notevine.getState();
        for (const t of [...s.tabs]) s.closeTab(t.path ?? t);
      });
      await page.waitForFunction(() => !window.__notevine.getState().openPath);
      await st(() => window.__notevine.getState().setModal("clip"));
      await page.fill(".clip-url", url);
      await page.click('.web-clip button:has-text("가져오기")');
      await page.waitForFunction(() => window.__notevine.getState().openPath, null, { timeout: 60000 });
      const note = await st(() => window.__notevine.getState().openPath);
      const text = read(note);
      const files = [...new Set([...text.matchAll(EMBED)].map((m) => m[1]))];
      const left = [...text.matchAll(WEB)].map((m) => m[1]);
      console.log(`# ${note}: 첨부 ${files.length}, 웹 주소로 남음 ${left.length}`);
      ok(files.length > 0 && !left.length, "그림을 모두 첨부로 받음 " + left.join(" "));
      ok(files.every((f) => fs.existsSync(path.join(VAULT, f)) && fs.statSync(path.join(VAULT, f)).size > 500), "첨부 파일이 있음");
      ok(!/tauri\.localhost|localhost:1420/.test(text), "앱 자신의 주소가 섞이지 않음");
      const n = await shown(files.length);
      ok(n >= files.length, `화면에 그려진 그림 ${n}/${files.length}`);
    }

    // Pictures an earlier version left as web addresses, with brackets in their captions.
    const { html, at } = await st(async (u) => {
      const p = await window.__TAURI_INTERNALS__.invoke("fetch_page", { url: u });
      return { html: p.html, at: p.url };
    }, URLS[0]);
    const srcs = [...html.matchAll(/<img[^>]+data-src="([^"]+)"/g)].map((m) => new URL(m[1].replace(/&#x3D;/gi, "=").replace(/&amp;/g, "&"), at).href);
    const web = [...new Set(srcs)].filter((u) => /\.(jpe?g|png)/i.test(u)).slice(0, 2);
    if (web.length) {
      fs.writeFileSync(path.join(VAULT, "예전.md"), "# 예전\n\n" + web.map((u, i) => `${i ? "![[그래픽 | 신문, 사진｜포토]]" : "![현수막.[사진｜포토]]"}(${u})`).join("\n\n") + "\n");
      await st(() => window.__notevine.getState().refreshTree());
      await st(() => window.__notevine.getState().openNote("예전.md"));
      await page.waitForFunction(() => document.querySelector(".cm-content")?.textContent.includes("예전"));
      await page.click(".web-menu > button");
      await page.click('.web-menu [role=menuitem]:has-text("웹 그림")');
      await page.waitForTimeout(4000);
      await page.keyboard.press("Control+s");
      await page.waitForTimeout(1000);
      const text = read("예전.md");
      ok([...text.matchAll(EMBED)].length === web.length && !text.match(WEB), "대괄호 설명이 있는 웹 그림도 모두 받기로 받음: " + JSON.stringify(text));
    } else console.log("# 첫 페이지에 data-src 그림이 없어 '모두 받기'는 건너뜀");
  } finally {
    await browser.close();
  }
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error("FAIL -", e.message);
  process.exit(1);
});
