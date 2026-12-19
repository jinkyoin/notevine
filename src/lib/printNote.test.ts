// @vitest-environment jsdom
// FR-EXP-01·02 PDF로 내보내기·인쇄: 인쇄용 상자, 노트 본문 읽기(쓰지 않음), 암호화 안내, 정리.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  readNote: vi.fn(),
  resolveAttachment: vi.fn(),
  attachmentPath: vi.fn(),
  resolveLink: vi.fn(),
  backupStatus: vi.fn(),
  printToPdf: vi.fn(),
  queryTable: vi.fn(),
  save: vi.fn(),
}));

vi.mock("../api", () => ({
  api: {
    readNote: mocks.readNote,
    resolveAttachment: mocks.resolveAttachment,
    attachmentPath: mocks.attachmentPath,
    resolveLink: mocks.resolveLink,
    backupStatus: mocks.backupStatus,
    printToPdf: mocks.printToPdf,
    queryTable: mocks.queryTable,
  },
  errorMessage: (e: unknown) => String(e),
}));
vi.mock("../store", () => ({
  useApp: Object.assign((select: (s: object) => unknown) => select(mocks.state), { getState: () => mocks.state }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: mocks.save }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => `asset://${p}`, invoke: vi.fn() }));
// The libraries themselves are not loaded here: a drawn block is marked the way they leave it.
vi.mock("./richBlocks", () => ({
  drawRichBlocks: vi.fn(async (root: HTMLElement) => {
    root.querySelectorAll("[data-mermaid]").forEach((d) => d.classList.add("drawn"));
    root.querySelectorAll("[data-tex]").forEach((m) => m.append(Object.assign(document.createElement("span"), { className: "katex" })));
  }),
}));

import { drawQueryTables } from "../components/queryPrint";
import { buildPrintBox, exportNotePdf, noteTextFor, pdfFileName, printNote, printReady, type PrintJob } from "./printNote";
import { registerShownNote } from "./shownNotes";
import { markVaultClosing, vaultHoldReason } from "./vaultHold";

const ROOT = "E:/orca/tmp/vault";
/** A job as startJob makes it: live while the folder on screen is the one it started in. */
const jobFor = (path: string, root = ROOT): PrintJob => {
  const live = () => (mocks.state.vault as { root: string } | null)?.root === root;
  return {
    root,
    path,
    live,
    check() {
      if (!live()) throw new Error("cancelled");
    },
  };
};
/** A promise and the way to settle it later. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const ask = vi.fn();
const toast = vi.fn();
const flushEditor = vi.fn(async () => true);
/** An editor on screen showing `path` (lib/shownNotes), as Editor registers it. */
const showing = (path: string, text: string, side = false, root = ROOT, how: { focused?: boolean; pending?: boolean } = {}) =>
  registerShownNote({ root, path, side, text: () => text, connected: () => true, focused: () => !!how.focused, pending: () => !!how.pending });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  Object.assign(mocks.state, {
    notes: [],
    vault: { root: ROOT },
    splitPath: null,
    switching: null,
    switchLocked: false,
    flushEditor,
    ask,
    toast,
  });
  mocks.resolveAttachment.mockResolvedValue(null);
  mocks.resolveLink.mockResolvedValue(null);
  mocks.backupStatus.mockResolvedValue({ encrypted: false });
  mocks.printToPdf.mockResolvedValue(undefined);
});
afterEach(() => {
  document.body.innerHTML = "";
  document.documentElement.className = "";
});

describe("pdfFileName", () => {
  it("is the note's name, without characters Windows refuses", () => {
    expect(pdfFileName("업무/제안 목차.md")).toBe("제안 목차.pdf");
    expect(pdfFileName("a:b?.md")).toBe("a_b_.pdf");
    expect(pdfFileName("끝에 점. .md")).toBe("끝에 점.pdf");
    expect(pdfFileName(" .md")).toBe("노트.pdf");
  });
});

describe("noteTextFor", () => {
  it("takes the note's text from the editor showing it, unsaved edits too, and never saves", async () => {
    mocks.readNote.mockResolvedValue("디스크의 옛 글");
    const main = showing("보고서.md", "# 저장 전 글");
    expect(await noteTextFor(jobFor("보고서.md"))).toBe("# 저장 전 글");
    expect(mocks.readNote).not.toHaveBeenCalled();
    expect(flushEditor).not.toHaveBeenCalled();
    main();
  });

  it("takes the right pane's text without saving it; the main pane goes first; another folder's editor doesn't count", async () => {
    mocks.readNote.mockResolvedValue("디스크의 옛 글");
    const other = showing("오른쪽.md", "다른 폴더", false, "E:/other");
    expect(await noteTextFor(jobFor("오른쪽.md"))).toBe("디스크의 옛 글");
    const right = showing("오른쪽.md", "오른쪽 창의 글", true);
    expect(await noteTextFor(jobFor("오른쪽.md"))).toBe("오른쪽 창의 글");
    const main = showing("오른쪽.md", "왼쪽 창의 글");
    expect(await noteTextFor(jobFor("오른쪽.md"))).toBe("왼쪽 창의 글");
    // The same note in both panes: the one being typed in has the latest text.
    const edited = showing("오른쪽.md", "저장 전 글", true, ROOT, { pending: true });
    expect(await noteTextFor(jobFor("오른쪽.md"))).toBe("저장 전 글");
    const typing = showing("오른쪽.md", "입력 중인 글", true, ROOT, { focused: true });
    expect(await noteTextFor(jobFor("오른쪽.md"))).toBe("입력 중인 글");
    edited();
    typing();
    expect(flushEditor).not.toHaveBeenCalled();
    other();
    right();
    main();
  });

  it("reads a note with nothing unsaved from its file", async () => {
    mocks.readNote.mockResolvedValue("파일 내용");
    expect(await noteTextFor(jobFor("다른.md"))).toBe("파일 내용");
    expect(flushEditor).not.toHaveBeenCalled();
  });
});

describe("printReady", () => {
  const box = (html: string) => Object.assign(document.createElement("div"), { innerHTML: html });

  it("waits for attachments, diagrams and formulas", () => {
    expect(printReady(box('<img data-embed="a.png">'))).toBe(false);
    expect(printReady(box('<div data-mermaid=""><pre><code>graph TD</code></pre></div>'))).toBe(false);
    expect(printReady(box('<div data-mermaid="" class="drawn"><svg></svg></div>'))).toBe(true);
    expect(printReady(box('<div data-mermaid=""><p class="mermaid-error">x</p></div>'))).toBe(true);
    expect(printReady(box('<span data-tex="x">$x$</span>'))).toBe(false);
    expect(printReady(box('<span data-tex="x"><span class="katex"></span></span>'))).toBe(true);
    expect(printReady(box("<p>글</p>"))).toBe(true);
  });
});

describe("buildPrintBox", () => {
  const NOTE = [
    "# 1. 사업 개요",
    "",
    "| 구분 | 금액 |",
    "| --- | --- |",
    "| 1차 | 100 |",
    "",
    "- [x] 끝난 일",
    "- [ ] 남은 일",
    "",
    "> [!중요] 마감",
    "> 12월 31일",
    "",
    "```mermaid",
    "graph TD; A-->B",
    "```",
    "",
    "$$x^2$$",
    "",
    "![발표](https://www.youtube.com/watch?v=abcdefghijk)",
    "",
    "![[없는그림.png]]",
  ].join("\n");

  it("draws the note like the read view in a box of its own, and takes it away after", async () => {
    const pb = await buildPrintBox(jobFor("업무/제안 목차.md"), NOTE);
    const box = document.querySelector<HTMLElement>("body > .nv-print")!;
    expect(box).toBe(pb.box);
    expect(document.documentElement.classList.contains("nv-printing")).toBe(true);
    expect(box.querySelector("h1.note-title")!.textContent).toBe("제안 목차");
    const view = box.querySelector(".note-view")!;
    expect(view.querySelector("table td")!.textContent).toBe("1차");
    expect(view.querySelector(".callout")).not.toBeNull();
    expect(view.querySelector("[data-mermaid].drawn")).not.toBeNull();
    expect(view.querySelector("[data-tex] .katex")).not.toBeNull();
    // Task boxes keep their marks, drawn as on screen; the box takes no clicks.
    const tasks = [...view.querySelectorAll<HTMLInputElement>("input.task")];
    expect(tasks.map((t) => [t.checked, t.disabled])).toEqual([
      [true, false],
      [false, false],
    ]);
    expect(box.inert).toBe(true);
    // No player (nothing from the network): the address instead.
    expect(view.querySelector("iframe, .nv-video")).toBeNull();
    expect(view.querySelector(".nv-print-video")!.textContent).toBe("YouTube: https://youtu.be/abcdefghijk");
    expect(view.querySelector(".missing")!.textContent).toContain("없는그림.png");
    expect(printReady(view as HTMLElement)).toBe(true);

    pb.done();
    expect(document.querySelector(".nv-print")).toBeNull();
    expect(document.documentElement.classList.contains("nv-printing")).toBe(false);
  });

  it("fills attachments by their path in the vault", async () => {
    mocks.resolveAttachment.mockResolvedValue("첨부/그림.png");
    mocks.attachmentPath.mockResolvedValue("E:/vault/첨부/그림.png");
    // jsdom loads no pictures: this one has.
    const complete = vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
    const pb = await buildPrintBox(jobFor("노트.md"), "![[그림.png]]");
    pb.done();
    complete.mockRestore();
    expect(mocks.resolveAttachment).toHaveBeenCalledWith("그림.png", "노트.md");
    expect(pb.box.querySelector("img")!.getAttribute("src")).toBe("asset://E:/vault/첨부/그림.png");
  });
});

describe("exportNotePdf", () => {
  beforeEach(() => {
    mocks.readNote.mockResolvedValue("# 본문");
    mocks.save.mockResolvedValue("E:/orca/tmp/out/제안 목차.pdf");
  });

  it("refuses a name the dialog let through without .pdf, rather than write a file it never asked about", async () => {
    mocks.save.mockResolvedValue("E:/orca/tmp/out/보고서.txt");
    await exportNotePdf("a.md");
    expect(mocks.printToPdf).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("보고서.txt"), "error");
  });

  it("asks where, prints the box to it, then clears the box", async () => {
    let boxWhilePrinting: Element | null = null;
    mocks.printToPdf.mockImplementation(async () => {
      boxWhilePrinting = document.querySelector(".nv-print");
    });
    await exportNotePdf("업무/제안 목차.md");
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: "제안 목차.pdf", filters: [{ name: "PDF", extensions: ["pdf"] }] }));
    expect(mocks.printToPdf).toHaveBeenCalledWith("E:/orca/tmp/out/제안 목차.pdf");
    expect(boxWhilePrinting).not.toBeNull();
    expect(document.querySelector(".nv-print")).toBeNull();
    expect(ask).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("제안 목차.pdf"));
  });

  it("does one at a time: a second export while one is printing writes nothing and says why", async () => {
    let release!: () => void;
    mocks.printToPdf.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
    const first = exportNotePdf("a.md");
    await vi.waitFor(() => expect(mocks.printToPdf).toHaveBeenCalledTimes(1));
    await exportNotePdf("b.md");
    expect(mocks.printToPdf).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll(".nv-print")).toHaveLength(1);
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("이미 PDF 내보내기나 인쇄를"), "error");
    release();
    await first;
    expect(toast).toHaveBeenCalledTimes(2);
    expect(toast).toHaveBeenLastCalledWith(expect.stringContaining("PDF로 저장했습니다"));
    expect(document.querySelector(".nv-print")).toBeNull();
  });

  it("does nothing when the save dialog is closed", async () => {
    mocks.save.mockResolvedValue(null);
    await exportNotePdf("a.md");
    expect(mocks.printToPdf).not.toHaveBeenCalled();
    expect(document.querySelector(".nv-print")).toBeNull();
  });

  it("says once per vault that the PDF of an encrypted vault is not encrypted", async () => {
    mocks.backupStatus.mockResolvedValue({ encrypted: true });
    ask.mockResolvedValueOnce(false);
    await exportNotePdf("a.md");
    expect(ask).toHaveBeenCalledTimes(1);
    expect(mocks.save).not.toHaveBeenCalled(); // stopped there

    ask.mockResolvedValueOnce(true);
    await exportNotePdf("a.md");
    expect(ask).toHaveBeenCalledTimes(2);
    expect(mocks.printToPdf).toHaveBeenCalledTimes(1);

    await exportNotePdf("a.md");
    expect(ask).toHaveBeenCalledTimes(2); // not again in this vault
    expect(mocks.printToPdf).toHaveBeenCalledTimes(2);

    mocks.state.vault = { root: "E:/orca/tmp/other" };
    ask.mockResolvedValueOnce(true);
    await exportNotePdf("a.md");
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it("tells when the PDF could not be written, and still clears the box", async () => {
    mocks.printToPdf.mockRejectedValue("쓸 수 없는 위치");
    await exportNotePdf("a.md");
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("쓸 수 없는 위치"), "error");
    expect(document.querySelector(".nv-print")).toBeNull();
    expect(document.documentElement.classList.contains("nv-printing")).toBe(false);
  });
});

describe("printNote", () => {
  it("keeps the box while the print window is open and clears it after", async () => {
    mocks.readNote.mockResolvedValue("# 인쇄");
    let boxWhilePrinting: Element | null = null;
    const print = vi.spyOn(window, "print").mockImplementation(() => {
      boxWhilePrinting = document.querySelector(".nv-print");
      setTimeout(() => window.dispatchEvent(new Event("afterprint")), 0);
    });
    await printNote("a.md");
    expect(print).toHaveBeenCalledTimes(1);
    expect(boxWhilePrinting).not.toBeNull();
    expect(document.querySelector(".nv-print")).toBeNull();
    expect(mocks.backupStatus).not.toHaveBeenCalled(); // paper: no encryption notice
    print.mockRestore();
  });
});

// Review P1: a note folder switch while the export is getting ready must not put the other folder's notes in it.
describe("the note folder is fixed for the whole job", () => {
  beforeEach(() => {
    mocks.save.mockResolvedValue("E:/orca/tmp/out/a.pdf");
  });

  it("an embed answered after the folder changed is not read, not drawn and not printed", async () => {
    const link = deferred<string | null>();
    mocks.resolveLink.mockReturnValue(link.promise);
    mocks.readNote.mockImplementation(async (p: string) => (p === "a.md" ? "A의 글\n\n![[shared]]" : "B_SECRET"));
    let seenInBox = "";
    mocks.printToPdf.mockImplementation(async () => {
      seenInBox = document.querySelector(".nv-print")?.textContent ?? "";
    });

    const job = exportNotePdf("a.md");
    await vi.waitFor(() => expect(mocks.resolveLink).toHaveBeenCalledWith("shared"));
    // While it gets ready the folder is held: a switch is refused with this reason (store.switchVault).
    expect(vaultHoldReason()).toContain("PDF");
    // Were the folder to change anyway, the answer that comes after is B's.
    mocks.state.vault = { root: "E:/B" };
    link.resolve("shared.md");
    await job;

    expect(mocks.readNote).not.toHaveBeenCalledWith("shared.md");
    expect(mocks.printToPdf).not.toHaveBeenCalled();
    expect(seenInBox).not.toContain("B_SECRET");
    expect(document.body.textContent).not.toContain("B_SECRET");
    expect(document.querySelector(".nv-print")).toBeNull();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("노트 폴더가 바뀌어"), "error");
    // Ended cleanly: the hold is gone and the next export runs.
    expect(vaultHoldReason()).toBeNull();
    mocks.state.vault = { root: ROOT };
    mocks.resolveLink.mockResolvedValue(null);
    await exportNotePdf("a.md");
    expect(mocks.printToPdf).toHaveBeenCalledTimes(1);
  });

  it("a folder change during the save dialog stops before anything is drawn", async () => {
    mocks.readNote.mockResolvedValue("# 글");
    mocks.save.mockImplementation(async () => {
      mocks.state.vault = { root: "E:/B" };
      return "E:/orca/tmp/out/a.pdf";
    });
    await exportNotePdf("a.md");
    expect(mocks.printToPdf).not.toHaveBeenCalled();
    expect(vaultHoldReason()).toBeNull();
  });

  it("does not start while a folder switch is under way", async () => {
    mocks.state.switching = "E:/B";
    await exportNotePdf("a.md");
    await printNote("a.md");
    expect(mocks.readNote).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(vaultHoldReason()).toBeNull();
  });

  it("does not start while the shown folder is being closed (its save question still open)", async () => {
    const release = markVaultClosing();
    await exportNotePdf("a.md");
    await printNote("a.md");
    expect(mocks.readNote).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(vaultHoldReason()).toBeNull();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("닫는 중"), "error");
    release();
    mocks.readNote.mockResolvedValue("# 글");
    await exportNotePdf("a.md");
    expect(mocks.printToPdf).toHaveBeenCalledTimes(1);
  });
});

// Review P2: the right pane's failed save must not send the old text on disk.
describe("the right pane's text", () => {
  it("is exported as shown even when its save failed, and nothing is saved for it", async () => {
    mocks.state.splitPath = "오른쪽.md";
    // A failed save leaves the saver pending: the editor still reports its text.
    const right = showing("오른쪽.md", "# 화면의 새 글", true);
    flushEditor.mockResolvedValue(false);
    mocks.readNote.mockResolvedValue("# 디스크의 옛 글");
    mocks.save.mockResolvedValue("E:/orca/tmp/out/r.pdf");
    let printed = "";
    mocks.printToPdf.mockImplementation(async () => {
      printed = document.querySelector(".nv-print")?.textContent ?? "";
    });
    await exportNotePdf("오른쪽.md");
    right();
    expect(printed).toContain("화면의 새 글");
    expect(printed).not.toContain("옛 글");
    expect(flushEditor).not.toHaveBeenCalled();
    expect(mocks.readNote).not.toHaveBeenCalled();
  });
});

// Review P3: the time limit covers everything that is awaited, and the job always ends.
describe("the time limit", () => {
  afterEach(() => vi.useRealTimers());

  it("stops waiting for an attachment that never answers, prints what is there, and lets the next job run", async () => {
    vi.useFakeTimers();
    mocks.readNote.mockResolvedValue("앞 글\n\n![[안 오는 그림.png]]");
    mocks.resolveAttachment.mockReturnValue(new Promise(() => {}));
    mocks.save.mockResolvedValue("E:/orca/tmp/out/a.pdf");
    const job = exportNotePdf("a.md");
    await vi.advanceTimersByTimeAsync(15_100);
    await job;
    expect(mocks.printToPdf).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("15초 안에 그리지 못해"), "error");
    expect(document.querySelector(".nv-print")).toBeNull();
    expect(vaultHoldReason()).toBeNull();
    mocks.resolveAttachment.mockResolvedValue(null);
    mocks.readNote.mockResolvedValue("# 다음");
    const next = exportNotePdf("b.md");
    await vi.advanceTimersByTimeAsync(100);
    await next;
    expect(mocks.printToPdf).toHaveBeenCalledTimes(2);
  });

  it("puts nothing that arrives late into the box", async () => {
    const att = deferred<string | null>();
    mocks.resolveAttachment.mockReturnValue(att.promise);
    mocks.attachmentPath.mockResolvedValue("E:/vault/늦은.png");
    const pb = await buildPrintBox(jobFor("a.md"), "![[늦은.png]]", 50);
    expect(pb.whole).toBe(false);
    att.resolve("늦은.png");
    await new Promise((r) => setTimeout(r, 0));
    expect(pb.box.querySelector("img")!.getAttribute("src")).toBeNull();
    pb.done();
  });

  it("gives up a note read that never answers and ends the job", async () => {
    vi.useFakeTimers();
    mocks.readNote.mockReturnValue(new Promise(() => {}));
    const job = printNote("a.md");
    await vi.advanceTimersByTimeAsync(15_100);
    await job;
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("너무 오래"), "error");
    expect(vaultHoldReason()).toBeNull();
    expect(document.querySelector(".nv-print")).toBeNull();
  });

  it("gives up a diagram or font that never finishes drawing", async () => {
    const { drawRichBlocks } = await import("./richBlocks");
    vi.mocked(drawRichBlocks).mockReturnValueOnce(new Promise(() => {}));
    const pb = await buildPrintBox(jobFor("a.md"), "```mermaid\ngraph TD; A-->B\n```", 50);
    expect(pb.whole).toBe(false);
    pb.done();
    expect(document.querySelector(".nv-print")).toBeNull();
  });
});

describe("condition tables on paper (FR-PRP-07)", () => {
  const QUERY = "# 모음\n\n```query\nwhere: type = 회의록 and #LX홀딩스\nshow: title, date, status\nsort: date desc\n```\n\n끝";
  const RESULT = {
    rows: [
      { path: "회의/b.md", title: "b", mtime: 20, props: { type: "회의록", date: "2026-12-15", status: "진행" } },
      { path: "기타/a.md", title: "a <b>굵게</b>", mtime: 10, props: { type: "회의록", date: "2026-12-01" } },
    ],
    total: 2,
    took_ms: 1,
  };
  const cells = (root: ParentNode) => [...root.querySelectorAll(".query-table tbody tr")].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent));

  it("prints the table read now in the job's folder, not the block's text", async () => {
    mocks.queryTable.mockResolvedValue(RESULT);
    const pb = await buildPrintBox(jobFor("모음.md"), QUERY);
    const body = pb.box.querySelector(".note-view")!;
    expect(body.querySelector("code.language-query")).toBeNull();
    expect(body.textContent).not.toContain("where:");
    expect([...body.querySelectorAll(".query-table th")].map((th) => th.textContent)).toEqual(["제목", "date", "status"]);
    expect(cells(body)).toEqual([
      ["b", "2026-12-15", "진행"],
      ["a <b>굵게</b>", "2026-12-01", ""],
    ]);
    // Text, no links and no HTML from a title.
    expect(body.querySelector(".query-table a, .query-table b")).toBeNull();
    expect(body.querySelector(".query-count")?.textContent).toBe("2개");
    expect(body.querySelector(".query-scroll")).toBeNull();
    expect(mocks.queryTable).toHaveBeenCalledTimes(1);
    expect(mocks.queryTable.mock.calls[0][0]).toMatchObject({ tags: ["LX홀딩스"], conds: [{ key: "type", op: "eq", value: "회의록" }], limit: 100 });
    pb.done();
  });

  it("prints every row up to the screen's limit, the heading row in a <thead> (repeated on each page)", async () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({ path: `n${i}.md`, title: `노트 ${i}`, mtime: i, props: {} }));
    mocks.queryTable.mockResolvedValue({ rows, total: 1200, took_ms: 1 });
    const pb = await buildPrintBox(jobFor("모음.md"), "```query\nlimit: 900\n```");
    const body = pb.box.querySelector(".note-view")!;
    expect(mocks.queryTable.mock.calls[0][0].limit).toBe(500);
    expect(body.querySelectorAll(".query-table tbody tr")).toHaveLength(500);
    expect(body.querySelector(".query-table thead tr")).not.toBeNull();
    expect(body.querySelector(".query-count")?.textContent).toBe("1200개 중 500개");
    pb.done();
  });

  it("prints a short notice instead of the text when the table can't be read", async () => {
    mocks.queryTable.mockRejectedValue("색인이 없습니다");
    const pb = await buildPrintBox(jobFor("모음.md"), QUERY);
    const body = pb.box.querySelector(".note-view")!;
    expect(body.querySelector(".query-table")).toBeNull();
    expect(body.querySelector("code.language-query")).toBeNull();
    expect(body.querySelector(".query-print .query-warn")?.textContent).toBe("조건 표를 불러오지 못했습니다: 색인이 없습니다");
    expect(pb.whole).toBe(true);
    pb.done();
  });

  it("prints the notice when the answer doesn't come in time, and nothing late goes in", async () => {
    const answer = deferred<typeof RESULT>();
    mocks.queryTable.mockReturnValue(answer.promise);
    const root = document.createElement("div");
    root.innerHTML = '<pre><code class="language-query">show: title\n</code></pre>';
    await drawQueryTables(root, () => true, 30);
    expect(root.querySelector(".query-warn")?.textContent).toContain("조건 표를 불러오지 못했습니다");
    answer.resolve(RESULT);
    await new Promise((r) => setTimeout(r, 0));
    expect(root.querySelector(".query-table")).toBeNull();
  });

  it("an answer that comes after the note folder changed is not printed, and the job stops", async () => {
    const answer = deferred<typeof RESULT>();
    mocks.queryTable.mockReturnValue(answer.promise);
    const building = buildPrintBox(jobFor("모음.md"), QUERY);
    const failed = building.then(
      () => null,
      (e: unknown) => e,
    );
    await new Promise((r) => setTimeout(r, 0));
    const box = document.querySelector(".nv-print")!;
    mocks.state.vault = { root: "E:/orca/tmp/other" };
    answer.resolve(RESULT);
    expect(await failed).toBeInstanceOf(Error);
    expect(box.querySelector(".query-table")).toBeNull();
    expect(document.querySelector(".nv-print")).toBeNull();
  });

  it("doesn't ask at all once the job's folder is gone", async () => {
    const root = document.createElement("div");
    root.innerHTML = '<pre><code class="language-query">show: title\n</code></pre>';
    await drawQueryTables(root, () => false);
    expect(mocks.queryTable).not.toHaveBeenCalled();
    expect(root.querySelector(".query-warn")).not.toBeNull();
  });

  it("leaves an embedded note's block as it is, like the read view", async () => {
    const root = document.createElement("div");
    root.innerHTML = '<div class="note-embed-body"><pre><code class="language-query">show: title\n</code></pre></div>';
    await drawQueryTables(root, () => true);
    expect(mocks.queryTable).not.toHaveBeenCalled();
    expect(root.querySelector("code.language-query")).not.toBeNull();
  });
});
