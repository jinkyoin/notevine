// PDF 본문 검색 (FR-SRC-08): 실제 PDF 엔진으로 글자를 뽑아 찾고, 그 쪽을 열고, 출처를 복사한다.
// 깨진 파일과 글자 없는 PDF가 섞여 있어도 나머지를 찾고, PDF 파일은 바뀌지 않는다.
// 사용: node tests/e2e/pdf-search.cjs [스크린샷 폴더] [더 넣어 볼 PDF 폴더]. 개발 빌드를 포트 9222로 띄운 뒤 실행.
const { chromium } = require("playwright-core");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const os = require("os");

const SHOTS = process.argv[2] || os.tmpdir();
const MORE = process.argv[3];
const VAULT = path.join(os.tmpdir(), "notevine-e2e", "pdfsearch-" + Date.now());

/** A PDF with these pages of lines. The font isn't embedded, so its Korean needs the app's own character maps. */
function makePdf(pages) {
  const objs = [];
  const add = (s) => objs.push(s);
  const kids = pages.map((_, i) => `${6 + i * 2} 0 R`).join(" ");
  add("<< /Type /Catalog /Pages 2 0 R >>");
  add(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  add("<< /Type /Font /Subtype /Type0 /BaseFont /Batang /Encoding /UniKS-UTF16-H /DescendantFonts [4 0 R] >>");
  add("<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Batang /CIDSystemInfo << /Registry (Adobe) /Ordering (Korea1) /Supplement 2 >> /FontDescriptor 5 0 R /DW 1000 >>");
  add("<< /Type /FontDescriptor /FontName /Batang /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>");
  pages.forEach((lines, i) => {
    const hex = (t) => Buffer.from(t, "utf16le").swap16().toString("hex");
    const body = lines.length ? `BT /F1 14 Tf 60 780 Td ${lines.map((l) => `<${hex(l)}> Tj 0 -24 Td`).join(" ")} ET` : "60 60 200 200 re f";
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${7 + i * 2} 0 R >>`);
    add(`<< /Length ${body.length} >>\nstream\n${body}\nendstream`);
  });
  let out = "%PDF-1.4\n";
  const at = objs.map((o, i) => {
    const pos = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return pos;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, "0")} 00000 n \n`).join("")}`;
  return Buffer.from(`${out}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, "latin1");
}

const files = {
  "본문.md": "# 본문\n\n예산 이야기는 노트에도 있다.\n",
  "자료/이름 모를 문서.pdf": makePdf([["표지"], ["두 번째 쪽이다."], ["본 사업의 업무개선 예산은 1억 원이다. 이 사업관", "리 계획은 다음과 같다.", "The annual budget was approved."]]),
  "자료/[공고] 요청서.pdf": makePdf([["제안요청서 예산 안내"]]),
  "자료/스캔.pdf": makePdf([[]]),
  "자료/깨짐.pdf": Buffer.from("%PDF-1.4\nnot really a pdf"),
  "자료/빈 파일.pdf": Buffer.alloc(0),
};
for (const [rel, data] of Object.entries(files)) {
  fs.mkdirSync(path.dirname(path.join(VAULT, rel)), { recursive: true });
  fs.writeFileSync(path.join(VAULT, rel), data);
}
const extra = MORE ? fs.readdirSync(MORE).filter((f) => /\.pdf$/i.test(f)) : [];
for (const f of extra) {
  fs.mkdirSync(path.join(VAULT, "더"), { recursive: true });
  fs.copyFileSync(path.join(MORE, f), path.join(VAULT, "더", f));
}
const pdfs = () =>
  fs
    .readdirSync(VAULT, { recursive: true })
    .filter((f) => /\.pdf$/i.test(f))
    .sort()
    .map((f) => [f, fs.statSync(path.join(VAULT, f)).mtimeMs, crypto.createHash("sha256").update(fs.readFileSync(path.join(VAULT, f))).digest("hex")]);

let failed = 0;
const check = (name, ok, got) => {
  if (!ok) failed++;
  console.log(ok ? "ok  " : "FAIL", name, ok ? "" : JSON.stringify(got));
};

(async () => {
  const before = JSON.stringify(pdfs());
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const page = browser.contexts()[0].pages().find((p) => /localhost:1420|tauri\.localhost/.test(p.url()));
  const errors = [];
  const outside = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("request", (r) => !/^(https?:\/\/(localhost:1420|tauri\.localhost|ipc\.localhost|asset\.localhost)|data:|blob:|ws:)/.test(r.url()) && outside.push(r.url()));
  await page.reload();
  await page.waitForSelector(".main, .start-card");
  await page.evaluate((v) => window.__notevine.getState().openVault(v), VAULT);
  await page.waitForFunction(() => window.__notevine.getState().notes.length === 1);
  const shot = (n) => page.screenshot({ path: path.join(SHOTS, `pdf-search-${n}.png`) });
  const rows = () =>
    page.$$eval(".pdf-results section", (ss) =>
      ss.flatMap((s) => [...s.querySelectorAll(".pdf-hit")].map((h) => `${s.querySelector(".pdf-hit-file").title} ${h.querySelector(".pdf-hit-page").textContent}: ${h.querySelector(".pdf-hit-text").textContent}`)),
    );
  const search = async (text) => {
    await page.fill(".search-input", text);
    await page.waitForTimeout(700);
    return rows();
  };

  // The usual search still looks in notes.
  await page.keyboard.press("Control+Shift+f");
  await page.fill(".search-input", "예산");
  await page.waitForSelector(".results li");
  check("notes are searched as before", (await page.textContent(".results")).includes("본문"));

  // From the command palette.
  await page.keyboard.press("Control+p");
  await page.keyboard.type("PDF 본문 검색");
  await page.keyboard.press("Enter");
  await page.waitForSelector('.search-in button[aria-pressed="true"]:text-is("PDF")');
  await page.waitForSelector(".pdf-skipped");
  await page.waitForSelector(".pdf-reading", { state: "detached", timeout: 60000 });

  const ko = await search("무개");
  check("Korean, part of a word", ko.length === 1 && ko[0] === "자료/이름 모를 문서.pdf p.3: 본 사업의 업무개선 예산은 1억 원이다.", ko);
  const split = await search("사업관리");
  check("a word broken over two lines", split.length === 1 && split[0].includes("p.3"), split);
  const en = await search('"annual budget"');
  check("English, any case", en.length === 1 && en[0].endsWith("The annual budget was approved."), en);
  check("no match says so", (await search("없는말")).length === 0 && (await page.textContent(".pdf-results")).includes("PDF 본문에 없습니다"));
  const both = await search("예산");
  check("every PDF is searched", both.length >= 2, both);
  const skipped = await page.$$eval(".pdf-skipped", (ds) => ds.map((d) => d.textContent));
  check("PDFs without text are told", skipped.some((t) => t.includes("스캔.pdf")), skipped);
  check("unreadable ones are told", skipped.some((t) => t.includes("깨짐.pdf") && t.includes("빈 파일.pdf") && t.includes("PDF 파일이 비었거나 깨졌습니다")), skipped);
  console.log("     ", JSON.stringify(skipped));
  await page.hover(".pdf-hit");
  await shot("results");

  // Copying the source.
  await page.evaluate(() => {
    window.__copied = [];
    navigator.clipboard.writeText = async (t) => void window.__copied.push(t);
  });
  for (const name of ["자료/[공고] 요청서.pdf", "자료/이름 모를 문서.pdf"]) await page.click(`section:has([title="${name}"]) .pdf-hit-copy`);
  const copied = await page.evaluate(() => window.__copied);
  check("copies the sentence and its page link", copied[1] === "> 본 사업의 업무개선 예산은 1억 원이다.\n>\n> [[자료/이름 모를 문서.pdf#page=3|이름 모를 문서.pdf p.3]]\n", copied);
  check("copying opens nothing", (await page.$(".pdf-view")) === null);

  // Opening the page.
  await page.click('section:has([title="자료/이름 모를 문서.pdf"]) .pdf-hit-open');
  await page.waitForSelector('.pdf-page[data-page="3"] .textLayer span');
  await page.waitForFunction(() => document.querySelector(".pdf-page-input")?.value === "3");
  check("opens the PDF at the page", true);
  await shot("page");
  await page.keyboard.press("Escape");

  // The copied links work in a note.
  fs.writeFileSync(path.join(VAULT, "인용.md"), `# 인용\n\n${copied.join("\n")}`);
  await page.waitForFunction(() => window.__notevine.getState().notes.length === 2);
  for (const [i, want] of [[0, "자료/[공고] 요청서.pdf"], [1, "자료/이름 모를 문서.pdf"]]) {
    await page.evaluate(() => {
      window.__notevine.getState().setReadMode(true);
      window.__notevine.getState().closePdf();
      window.__notevine.getState().openNote("인용.md");
    });
    await page.locator(".note-view a.wikilink").nth(i).click();
    await page.waitForSelector(".pdf-view");
    const view = await page.evaluate(() => window.__notevine.getState().pdfView);
    check(`the copied link opens ${want}`, view.path === want && (i === 0 || view.page === 3), view);
  }

  // A new PDF, and one that goes away.
  fs.writeFileSync(path.join(VAULT, "새 문서.pdf"), makePdf([["나중에 넣은 예산서"]]));
  fs.unlinkSync(path.join(VAULT, "자료", "[공고] 요청서.pdf"));
  await page.waitForFunction(() => {
    const t = [...document.querySelectorAll(".pdf-hit-file")].map((e) => e.title);
    return t.includes("새 문서.pdf") && !t.some((x) => x.includes("공고"));
  });
  check("added and deleted PDFs are followed", true);
  fs.unlinkSync(path.join(VAULT, "새 문서.pdf"));
  const kept = JSON.parse(before).filter(([f]) => !f.includes("공고"));
  check("the PDFs are unchanged", JSON.stringify(pdfs()) === JSON.stringify(kept));

  if (extra.length) {
    for (const q of (process.env.QUERIES || "").split("|").filter(Boolean)) console.log("extra", q, JSON.stringify((await search(q)).filter((r) => r.startsWith("더/")).slice(0, 5)), await page.textContent(".result-summary"));
    console.log("extra skipped:", JSON.stringify(await page.$$eval(".pdf-skipped", (ds) => ds.map((d) => d.textContent))));
  }
  check("nothing is requested from outside", outside.length === 0, outside);
  check("no page errors", errors.length === 0, errors);
  await browser.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error("FAILED:", e.message);
  process.exit(1);
});
