// @vitest-environment jsdom
// '노트 점검' 플러그인(plugins/note-check, FR-EXT-02): 링크 판정은 앱의 색인·편집기 규칙과 같아야 한다.
import { describe, expect, it } from "vitest";
import code from "../../plugins/note-check/main.js?raw";
import { cleanPanelHtml } from "../plugins";
import { noteExists } from "../editor/wikilinks";
import { runPlugin, settle } from "./pluginRunner.testutil";

const FM = "---\ntype: 메모\n---\n";
const items = (p: ReturnType<typeof runPlugin>) => [...p.doc().querySelectorAll("ul li")].map((li) => li.textContent!.replace(/\s+/g, " ").trim());
const links = async (body: string, others: Record<string, string> = {}, aliases: Record<string, string[]> = {}) => {
  const p = runPlugin(code, { "a.md": FM + body, ...others }, { aliases });
  await settle();
  await p.act("check", { required: "" });
  return items(p).filter((t) => t.startsWith("대상 노트가 없는 링크")).map((t) => t.replace(/^.*?: /, "").replace(/ \d+번째 줄$/, ""));
};

describe("note-check plugin: links", () => {
  it("follows the app's rules: names, paths, other names, letter case, anchors, NFD", async () => {
    const others = { "일/회의록.md": FM, "일/v1.2.md": FM, "기관.md": FM };
    const body = [
      "[[회의록]] [[회의록#결정|지난 회의]] [[회의록.MD]] [[일/회의록]] ![[회의록]] [[#제목]] [[a]]",
      `[[${"회의록".normalize("NFD")}]] [[kywa]] [[Node.js]] | [[회의록\\|표 안]] |`,
      "[[없음]] ![[없는 임베드#가|나]] [[다른/회의록]] [[일/KYWA]]",
    ].join("\n");
    expect(await links(body, others, { "기관.md": ["KYWA", "Node.js"] })).toEqual(["[[없음]]", "![[없는 임베드#가|나]]", "[[다른/회의록]]", "[[일/KYWA]]"]);
  });

  it("agrees with the editor on what exists", async () => {
    const notes = [{ path: "일/회의록.md", title: "회의록", aliases: ["KYWA"] }, { path: "a.md", title: "a" }];
    for (const target of ["회의록", "일/회의록", "KYWA", "a", "A.md", "없음", "일/없음", "일/KYWA", "나/회의록"]) {
      const missing = await links(`[[${target}]]`, { "일/회의록.md": FM }, { "일/회의록.md": ["KYWA"] });
      expect([target, missing.length === 0]).toEqual([target, noteExists(notes, target)]);
    }
  });

  it("leaves out files, code, HTML tags and the address of a Markdown link; reads a link's text", async () => {
    const body = "[[견적서.xlsx]] ![[그림.png]] `[[코드]]` ``a ` [[코드2]]`` <a title=\"[[태그]]\">\n```\n[[블록]]\n```\n~~~\n```\n[[블록2]]\n~~~\n[글 [[글 속]] x](주소[[y]].md)";
    expect(await links(body)).toEqual(["[[글 속]]"]);
  });
});

describe("note-check plugin: properties", () => {
  it("finds missing and empty required properties, whatever form they are written in", async () => {
    const files = {
      "일/없음.md": "본문",
      "일/빈.md": "---\ntype:\nstatus: \"\"\ntags: []\n---\n",
      "일/있음.md": "---\n'type': 회의 # 설명\nstatus:\n- 진행\ntags: [a, 'b, c']\n---\n",
      "일/여러 줄.md": "---\ntype: >\n  긴 글\nstatus: [\n  진행\n]\ntags:\n  - a\n---\n",
    };
    const p = runPlugin(code, files, { active: "일/없음.md" });
    await settle();
    await p.act("check", { required: "type, status, tags", dates: "" });
    expect(items(p)).toEqual([
      '필수 속성 "type": (빈 값) 2번째 줄', '필수 속성 "status": (빈 값) 3번째 줄', '필수 속성 "tags": (빈 값) 4번째 줄',
      '필수 속성 "type": (속성 없음)', '필수 속성 "status": (속성 없음)', '필수 속성 "tags": (속성 없음)',
    ]);
    expect([...p.doc().querySelectorAll("p > b")].map((b) => b.textContent)).toEqual(["6건을 찾았습니다", "일/빈.md", "일/없음.md"]);
  });

  it("finds dates of the wrong form or of no real day, in date properties and task due dates", async () => {
    const good = "---\ntype: a\ndate: 2026-12-23\ncreated: 2026-12-23 10:30\nupdated: \"2024-02-29T01:00\"\n제목: 2026.1.1\n---\n- [ ] 일 📅 2026-12-30\n- [ ] 📅 일정 잡기\n글 📅 2026.1.1";
    const bad = "---\ntype: a\ndate: 2026.12.23\ncreated: 2026-02-30\ndeadline: [2026-12-01, 내일]\n---\n- [ ] 일 📅 2026-13-01";
    const p = runPlugin(code, { "good.md": good, "bad.md": bad });
    await settle();
    await p.act("check");
    expect(items(p)).toEqual([
      '잘못된 날짜 "date": 2026.12.23 3번째 줄', '잘못된 날짜 "created": 2026-02-30 4번째 줄', '잘못된 날짜 "deadline": 내일 5번째 줄', "잘못된 할 일 날짜: 📅 2026-13-01 7번째 줄",
    ]);
  });

  it("saves the names in a note, keeps what else is in it, and reads them back", async () => {
    const files: Record<string, string> = { "a.md": FM };
    const p = runPlugin(code, files);
    await settle();
    await p.act("save", { required: "type, 담당: 자, type", dates: "마감일" });
    expect(files["노트 점검 설정.md"]).toContain('필수 속성: [type, "담당: 자"]\n날짜 속성: [마감일]\n---');
    files["노트 점검 설정.md"] = "---\r\ntags: [내것]\r\n필수 속성:\r\n  - type\r\n  - status\r\n기타: 1\r\n---\r\n내 글\r\n";
    const again = runPlugin(code, files);
    await settle();
    expect(again.values()).toMatchObject({ required: "type, status", dates: expect.stringContaining("deadline") });
    await again.act("save", { required: "status", dates: "date" });
    expect(files["노트 점검 설정.md"]).toBe("---\r\ntags: [내것]\r\n필수 속성: [status]\r\n기타: 1\r\n날짜 속성: [date]\r\n---\r\n내 글\r\n");
  });
});

describe("note-check plugin: scope and panel", () => {
  it("checks the current folder with its subfolders, without templates and _안내, and changes no note", async () => {
    const files = { "일/a.md": "", "일/하위/b.md": "", "일/90.템플릿/c.md": "", "일/_안내.md": "", "밖.md": "" };
    const before = { ...files };
    const p = runPlugin(code, files, { active: "일/a.md" });
    await settle();
    await p.commands.check();
    expect(p.html()).toContain("노트 2개 점검");
    await p.menu.check("일/90.템플릿");
    expect(p.html()).toContain("노트 1개 점검");
    await p.events["folder-select"]("일/하위");
    expect(p.values().folder).toBe("일/하위");
    expect(files).toEqual(before);
  });

  it("goes on past a note it can't read, and says so", async () => {
    const p = runPlugin(code, { "a.md": FM, "b.md": "" });
    p.state.broken.add("a.md");
    await settle();
    await p.act("check");
    expect(p.html()).toContain("읽지 못해 점검하지 않은 노트 1개");
    expect(items(p)).toContain('필수 속성 "type": (속성 없음)');
  });

  it("does not draw the panel again while names are typed and a note of the same folder opens", async () => {
    const p = runPlugin(code, { "일/a.md": "", "일/b.md": "" }, { active: "일/a.md" });
    await settle();
    const html = p.html();
    let read = false;
    p.state.onRead = () => (read = true);
    await p.events["note-open"]("일/b.md");
    expect([p.html(), read]).toEqual([html, false]);
  });

  it("shows note text as text, and long results a part at a time", async () => {
    const p = runPlugin(code, { "a.md": FM + "[[<img src=x onerror=1>]]\n" + "[[없음]]\n".repeat(250) });
    await settle();
    await p.act("check");
    expect(p.doc().querySelector("img")).toBeNull();
    expect(items(p)).toHaveLength(200);
    await p.act("more");
    expect(items(p)).toHaveLength(251);
    const kept = new DOMParser().parseFromString(cleanPanelHtml(p.html()), "text/html").body.innerHTML;
    expect(kept).toBe(p.doc().body.innerHTML);
  });
});
