// @ts-expect-error type error without @types/node package
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { FOLDER_COLORS } from "../editor/colors";
import { CALLOUTS, calloutHead, calloutNameProblem, customCallouts, setCustomCallouts } from "./callout";
import { noteToHtml } from "./renderNote";

describe("calloutHead", () => {
  it("reads the type and title", () => {
    expect(calloutHead("[!중요] 계약 조건")).toMatchObject({ type: { kind: "important" }, title: "계약 조건", markLen: 5 });
    expect(calloutHead("[!주의]")).toMatchObject({ type: { kind: "warning" }, title: "" });
    expect(calloutHead("[!WARNING]- 접힘")).toMatchObject({ type: { kind: "warning" }, title: "접힘", markLen: 11 });
    expect(calloutHead("[!tip]")?.type.label).toBe("팁");
    expect(calloutHead("[!모름]")?.type.kind).toBe("note");
    expect(calloutHead("그냥 인용")).toBeNull();
    expect(calloutHead("[!중요]뒤에 붙음")).toBeNull();
  });

  it.each([
    ["결정", "decision"],
    ["decision", "decision"],
    ["질문", "question"],
    ["question", "question"],
    ["FAQ", "question"],
    ["help", "question"],
    ["아이디어", "idea"],
    ["idea", "idea"],
  ])("reads [!%s] as a %s box", (name, kind) => {
    expect(calloutHead(`[!${name}]`)?.type.kind).toBe(kind);
  });

  it("offers every kind in the format bar, the four importance kinds first", () => {
    expect(CALLOUTS.map((c) => c.label)).toEqual(["중요", "주의", "참고", "팁", "결정", "질문", "아이디어"]);
  });

  it("gives every kind its own color for the box and the editor", () => {
    const css = readFileSync("src/App.css", "utf8");
    for (const { kind } of CALLOUTS) {
      expect(css).toContain(`.callout-${kind},\n.cm-callout-${kind} {\n  --co:`);
    }
  });
});

describe("callout types the user added", () => {
  afterEach(() => setCustomCallouts([]));

  it("are read by name, spaces and case included, in their color and icon", () => {
    setCustomCallouts([{ name: "할 일", icon: "✔️x", color: "#2F9E44" }, { name: "Plan", icon: "", color: "#e03131" }]);
    expect(calloutHead("[!할 일] 오늘")).toMatchObject({ type: { kind: "c-2f9e44", label: "할 일", icon: "✔️" }, title: "오늘", markLen: 6 });
    expect(calloutHead("[!plan]")?.type).toMatchObject({ kind: "c-e03131", label: "Plan", icon: "P" });
    expect(calloutHead("[!할 일]".normalize("NFD"))?.type.label).toBe("할 일");
    expect(noteToHtml("> [!할 일]\n> 가")).toContain('class="callout callout-c-2f9e44"><div class="callout-title"><span class="callout-icon">✔️</span>할 일</div>');
  });

  it("become a plain 참고 box once removed", () => {
    expect(calloutHead("[!할 일]")?.type.kind).toBe("note");
  });

  it("leave out what a hand-written file has wrong, and never replace the app's own", () => {
    setCustomCallouts([{ name: "중요", icon: "x", color: "#e03131" }, { name: "a]b", icon: "", color: "" }, { name: "가", icon: "<b>", color: "red;}" }, { name: "가", icon: "", color: "" }, null, {}] as never);
    expect(customCallouts()).toEqual([{ kind: "c-1c7ed6", label: "가", icon: "<" }]);
    expect(noteToHtml("> [!가]")).toContain('<span class="callout-icon">&lt;</span>');
    expect(calloutHead("[!중요]")?.type.kind).toBe("important");
    setCustomCallouts(undefined);
    expect(customCallouts()).toEqual([]);
  });

  it("have a usable name of their own", () => {
    setCustomCallouts([{ name: "일정", icon: "", color: "#e03131" }]);
    expect(["", " ", "a[b", "a\nb", "가".repeat(21), "Warning", " 일정 ", "회의 1", "constructor"].map((n) => calloutNameProblem(n))).toEqual(["empty", "empty", "chars", "chars", "long", "taken", "taken", null, null]);
    expect(calloutNameProblem("일정", "일정")).toBeNull();
    expect(calloutHead("[!constructor]")?.type.kind).toBe("note");
  });

  it("can have each color offered", () => {
    const css = readFileSync("src/App.css", "utf8");
    for (const { value } of FOLDER_COLORS) expect(css).toContain(`.callout-c-${value.slice(1)},\n.cm-callout-c-${value.slice(1)} {\n  --co: ${value};`);
  });
});

describe("callouts in the reading view", () => {
  it("draw a colored box with a title and body", () => {
    const html = noteToHtml("> [!중요]\n> 계약 금액은 **연도별**로 정한다.\n> - 1차년도\n");
    expect(html).toContain('class="callout callout-important"');
    expect(html).toContain("</span>중요</div>");
    expect(html).toContain("<strong>연도별</strong>");
    expect(html).toContain("<li>1차년도</li>");
    expect(html).not.toContain("<blockquote>");
  });

  it("use the written title, and leave plain quotes alone", () => {
    expect(noteToHtml("> [!주의] 마감 *임박*")).toContain("</span>마감 <em>임박</em></div>");
    expect(noteToHtml("> 그냥 인용")).toContain("<blockquote>");
  });
});
