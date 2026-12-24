// @vitest-environment jsdom
// '회의록 후속 작업' 플러그인(plugins/meeting-tasks, FR-EXT-02): 추리기, 확인 전에는 아무것도 만들지 않기, 작업 노트 속성.
import { describe, expect, it } from "vitest";
import code from "../../plugins/meeting-tasks/main.js?raw";
import { cleanPanelHtml } from "../plugins";
import { readFrontmatter } from "./frontmatter";
import { runPlugin, settle } from "./pluginRunner.testutil";

const MEETING = `---
type: meeting
date: 2026-12-22
participants: []
---

# 주간 후속 작업 회의

- 일시: 2026-12-22 10:00
- 참석자: 홍길동, 김철수

## 논의 내용

- 할 일이 많다는 이야기

## 결정 사항

- **1월**에 개통한다
  - 예산은 그대로
- 업체는 [[업체/가나다|가나다]]로 한다

## 할 일

- [ ] 보고서 작성 (홍길동 / 2026-12-30)
- [x] 회의실 예약 (김철수 / 12/20)
- [ ] 계약서 검토, 담당: 김철수, 기한: 1월 5일
- [ ] 견적 받기 @lee 📅 2026-12-28
- [ ] 자료 정리
  - 담당: 박영희
  - 마감일: 2026.12.31
  - 지난번 양식 사용
- [ ] (담당 / 기한)

## 비고

- 다음 회의는 화요일
`;

async function read(text: string, extra: Record<string, string> = {}, path = "회의/주간.md") {
  const files: Record<string, string> = { [path]: text, ...extra };
  const p = runPlugin(code, files, { active: path });
  await settle();
  await p.commands.read();
  const v = p.values();
  const rows: [unknown, unknown, unknown, unknown][] = [];
  for (let i = 0; `t${i}` in v; i++) rows.push([v[`a${i}`], v[`t${i}`], v[`w${i}`], v[`d${i}`]]);
  const decisions = [...p.doc().querySelectorAll("ul li label")].map((l) => l.textContent!.trim());
  return { p, files, rows, decisions };
}

describe("meeting-tasks plugin", () => {
  it("finds decisions, and tasks with their person and due date", async () => {
    const { rows, decisions } = await read(MEETING);
    expect(decisions).toEqual(["1월에 개통한다", "업체는 가나다로 한다"]);
    expect(rows).toEqual([
      [true, "보고서 작성", "홍길동", "2026-12-30"],
      [false, "회의실 예약", "김철수", "2026-12-20"],
      [true, "계약서 검토", "김철수", "2027-01-05"],
      [true, "견적 받기", "lee", "2026-12-28"],
      [true, "자료 정리", "박영희", "2026-12-31"],
    ]);
  });

  it("makes nothing until confirmed, then a note for each picked task with what the user changed", async () => {
    const { p, files } = await read(MEETING);
    expect(Object.keys(files)).toEqual(["회의/주간.md"]);
    await p.act("make", { a2: false, a3: false, a4: false, g1: false, w0: "이 순신: 팀장", d0: "2027-01-02", t0: "보고서: 최종/작성" });
    expect(Object.keys(files)).toEqual(["회의/주간.md", "회의/보고서 최종 작성.md"]);
    expect(files["회의/주간.md"]).toBe(MEETING);
    const note = files["회의/보고서 최종 작성.md"];
    const { props, error } = readFrontmatter(note);
    expect(error).toBeNull();
    expect(Object.fromEntries(props.map((x) => [x.key, x.value]))).toMatchObject({ type: "task", status: "할 일", 담당자: "이 순신: 팀장", 마감일: "2027-01-02" });
    expect(props.find((x) => x.key === "마감일")!.type).toBe("date");
    expect(note).toContain("- 회의록: [[회의/주간|주간]]");
    expect(note).toContain("- 회의록 원문: 보고서 작성 (홍길동 / 2026-12-30)");
    expect(note).toContain("- 1월에 개통한다\n  - 예산은 그대로");
    expect(note).not.toContain("업체는");
    expect(note).not.toContain("- [ ]");
  });

  it("cancel makes nothing; the preview stays while other notes are opened", async () => {
    const { p, files } = await read(MEETING);
    const html = p.html();
    p.state.active = "다른.md";
    await p.events["note-open"]("다른.md");
    expect(p.html()).toBe(html);
    await p.act("cancel");
    expect(p.html()).not.toContain("고른 작업을 노트로 만들기");
    expect(Object.keys(files)).toHaveLength(1);
  });

  it("makes the notes in the folder pressed in the file tree, without drawing over what is typed", async () => {
    const files: Record<string, string> = { "일/회의.md": "## 할 일\n- [ ] 보고서 작성", "작업/a.md": "" };
    const p = runPlugin(code, files, { active: "일/회의.md" });
    await settle();
    await p.act("read");
    expect(p.doc().querySelector('select[name="folder"][data-folder]')).not.toBeNull();
    const html = p.html();
    await p.events["folder-select"]("작업");
    expect(p.html()).toBe(html);
    // The app has changed the box by now.
    await p.act("make", { folder: "작업" });
    expect(Object.keys(files)).toContain("작업/보고서 작성.md");
  });

  it("two presses make the notes once", async () => {
    const { p, files } = await read(MEETING);
    await Promise.all([p.act("make"), p.act("make")]);
    expect(Object.keys(files)).toHaveLength(5);
  });

  it("never writes over a note of the same name, and leaves such tasks unpicked", async () => {
    const { p, files, rows } = await read(MEETING, { "회의/보고서 작성.md": "내 글" });
    expect(rows[0][0]).toBe(false);
    await p.act("make", { a0: true, a2: false, a3: false, a4: false });
    expect(files["회의/보고서 작성.md"]).toBe("내 글");
    expect(files["회의/보고서 작성 1.md"]).toContain("담당자: 홍길동");
  });

  it("when a note can't be made, those made leave the list so a retry does not repeat them", async () => {
    const { p, files } = await read(MEETING);
    p.state.broken.add("계약서 검토");
    await p.act("make");
    expect(p.last()).toContain("작업 노트 1개를 만든 뒤 멈췄습니다");
    p.state.broken.clear();
    await p.act("make");
    expect(Object.keys(files).filter((f) => f.includes("보고서"))).toHaveLength(1);
    expect(Object.keys(files)).toHaveLength(5);
  });

  it("reads tables, bold labels and callouts, and skips code and 없음", async () => {
    const { rows, decisions } = await read(
      "# 회의\n날짜: 2026-12-22\n\n**결정 사항**\n\n1. 가격 동결\n2. 없음\n\n**후속 조치:**\n\n| No | 내용 | 담당 | 기한 |\n|---|---|---|---|\n| 1 | 공지 \\| 안내 | 홍길동 | 12/24 |\n| 2 | 점검 |  | 미정 |\n\n**참고**\n- 무관\n\n> [!결정] 휴무일 확정\n> - 1월 2일 휴무\n\n```\n- [ ] 코드\n```\n",
    );
    expect(decisions).toEqual(["가격 동결", "휴무일 확정", "1월 2일 휴무"]);
    expect(rows).toEqual([
      [true, "공지 | 안내", "홍길동", "2026-12-24"],
      [true, "점검", "", ""],
    ]);
  });

  it("does not take a date or bracket in the text for a due date or person", async () => {
    const { rows } = await read("# 회의\n## 후속 작업\n- 2026-12-01 자료 다시 보기 (초안)\n- 버전 1.2 배포\n- 서버 점검 (12월 40일)\n");
    expect(rows.map((r) => r.slice(1))).toEqual([
      ["2026-12-01 자료 다시 보기 (초안)", "", ""],
      ["버전 1.2 배포", "", ""],
      ["서버 점검 (12월 40일)", "", ""],
    ]);
  });

  it("notes made from a #비공개 note are #비공개 too, and a note name wiki links can't hold is linked", async () => {
    const { p, files } = await read("## 할 일\n- CON\n\n#비공개/회사", {}, "회의/주간 [1].md");
    await p.act("make", { folder: "" });
    expect(files["작업 CON.md"]).toContain("tags: [비공개]");
    expect(files["작업 CON.md"]).toContain("[주간 (1)](%ED%9A%8C%EC%9D%98/%EC%A3%BC%EA%B0%84%20%5B1%5D.md)");
  });

  it("shows note text as text; the app's cleaning takes nothing out", async () => {
    const { p } = await read('## 할 일\n- a & "b" <img src=x onerror=1> <c\n');
    expect(p.doc().querySelector("img")).toBeNull();
    const kept = new DOMParser().parseFromString(cleanPanelHtml(p.html()), "text/html").body.innerHTML;
    expect(kept).toBe(p.doc().body.innerHTML);
  });
});
