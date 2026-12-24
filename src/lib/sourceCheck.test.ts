// @vitest-environment jsdom
// 'LLMWiki 출처 점검' 플러그인(plugins/source-check, FR-EXT-02).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import noteCheck from "../../plugins/note-check/main.js?raw";
import code from "../../plugins/source-check/main.js?raw";
import { cleanPanelHtml } from "../plugins";
import { runPlugin, settle } from "./pluginRunner.testutil";

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 24, 9) }));
afterEach(() => void vi.useRealTimers());

type P = ReturnType<typeof runPlugin>;
const items = (p: P) => [...p.doc().querySelectorAll("ul li")].map((li) => li.textContent!.replace(/\s+/g, " ").trim());
const RULES = { folder: "위키", props: "source", sections: "출처" };
const check = async (files: Record<string, string>, rules: Record<string, string> = {}, opts: Parameters<typeof runPlugin>[2] = {}) => {
  const p = runPlugin(code, files, opts);
  await settle();
  await p.act("check", { ...RULES, ...rules });
  return p;
};
const src = (value: string) => `---\nsource: ${value}\n---\n`;

it("reads links and properties with the same code as 노트 점검", () => {
  const shared = (s: string) => /\/\/ -+ links[\s\S]*?(?=\/\/ -+ the check)/.exec(s)![0];
  expect(shared(code)).toBe(shared(noteCheck));
});

describe("source-check plugin: settings", () => {
  it("only guides until a folder and a place for sources are set: no warning, no new note or folder", async () => {
    const files: Record<string, string> = { "일/a.md": "글", "일/b.md": "글" };
    const before = { ...files };
    const p = runPlugin(code, files, { active: "일/a.md" });
    await settle();
    expect(items(p)).toHaveLength(2);
    await p.commands.check();
    await p.menu.check("일");
    expect(items(p)).toEqual([expect.stringContaining("출처를 적는 곳을 정하세요")]);
    await p.act("check", { folder: "", props: "source" });
    expect(items(p)).toEqual(["점검할 폴더를 고르세요."]);
    expect(p.html()).not.toContain("출처 없음");
    expect(files).toEqual(before);
  });

  it("works in any folder, also the whole note folder; says so when the folder is gone", async () => {
    const files = { "자료실/a.md": "글", "b.md": "글" };
    expect((await check(files, { folder: "자료실" })).html()).toContain("노트 1개 점검");
    const p = await check(files, { folder: "/" });
    expect(p.html()).toContain("노트 2개 점검");
    await p.menu.check("자료실");
    expect(p.html()).toContain("노트 1개 점검");
    expect((await check(files, { folder: "LLMWiki" })).html()).toContain("이 폴더에 점검할 노트가 없습니다");
  });

  it("follows the folder picked in the file tree, and keeps the rules and what was found", async () => {
    const files = { "위키/a.md": "", "자료/b.md": "", "자료/c.md": "" };
    const p = await check(files);
    expect(p.doc().querySelector('select[name="folder"][data-folder]')).not.toBeNull();
    const html = p.html();
    await p.events["folder-select"]("자료");
    expect(p.html()).toBe(html);
    await p.act("kind", { folder: "자료" }, "출처 없음");
    expect(items(p)).toHaveLength(1);
    expect(p.values()).toMatchObject({ folder: "자료", props: "source" });
    await p.commands.check();
    expect(p.html()).toContain("노트 2개 점검");
    await p.act("save");
    const again = runPlugin(code, files);
    await settle();
    expect(again.values().folder).toBe("자료");
    await again.events["folder-select"]("위키");
    await again.commands.check();
    expect(again.html()).toContain("노트 1개 점검");
  });

  it("refuses date rules that can't be used", async () => {
    expect(items(await check({ "위키/a.md": "" }, { reviewed: "reviewed", days: "석 달" }))).toEqual([expect.stringContaining("숫자")]);
    expect(items(await check({ "위키/a.md": "" }, { days: "90" }))).toEqual([expect.stringContaining("검토일 속성도")]);
  });

  it("saves the settings in a note, keeps what else is in it, and reads them back", async () => {
    const files: Record<string, string> = { "위키/a.md": src("https://a.b") };
    const all = { ...RULES, folder: "위키", props: "source, 출처: 원문", exclude: "index", reviewed: "검토일", days: "90", updated: "updated, 갱신일" };
    const p = runPlugin(code, files);
    await settle();
    await p.act("save", all);
    expect(files["출처 점검 설정.md"]).toContain(
      '---\ntype: 설정\n점검 폴더: 위키\n출처 속성: [source, "출처: 원문"]\n출처 섹션: [출처]\n뺄 이름: [index]\n검토일 속성: 검토일\n검토 주기(일): 90\n출처 갱신일 속성: [updated, 갱신일]\n---\n',
    );
    const again = runPlugin(code, files);
    await settle();
    expect(again.values()).toEqual(all);
    files["출처 점검 설정.md"] = "---\r\n내것: 1\r\n출처 속성:\r\n  - source\r\n점검 폴더: 위키\r\n---\r\n내 글\r\n";
    const third = runPlugin(code, files);
    await settle();
    await third.commands.check();
    expect(third.html()).toContain("문제를 찾지 못했습니다");
    await third.act("save", { folder: "/", sections: "" });
    expect(files["출처 점검 설정.md"]).toBe('---\r\n내것: 1\r\n출처 속성: [source]\r\n점검 폴더: "/"\r\n출처 섹션: []\r\n뺄 이름: []\r\n검토일 속성: ""\r\n검토 주기(일): ""\r\n출처 갱신일 속성: []\r\n---\r\n내 글\r\n');
    expect(files["위키/a.md"]).toBe(src("https://a.b"));
  });
});

describe("source-check plugin: sources", () => {
  it("finds notes without a source, whether its place is empty or not there", async () => {
    const files = {
      "위키/a.md": "글 [[원본]]", "위키/b.md": "---\nsource:\n---\n", "위키/c.md": "## 출처\n\n<!-- 적을 것 -->\n\n## 다음\n[[원본]]",
      "위키/d.md": "```\n## 출처\n- [[원본]]\n```", "위키/e.md": "## 📚 5. 출처:\n### 책\n- [[원본]]", "위키/f.md": src('"[[원본]]"'), "원본.md": "",
      "위키/_안내.md": "", "위키/템플릿/t.md": "", "위키/raw/r.md": "", "위키/index.md": "",
    };
    const p = await check(files, { exclude: "raw, Index" });
    expect(items(p)).toEqual(["출처 없음: (출처 속성·섹션 없음)", "출처 없음: (적는 자리는 있지만 비어 있음)", "출처 없음: (적는 자리는 있지만 비어 있음)", "출처 없음: (출처 속성·섹션 없음)"]);
    expect([...p.doc().querySelectorAll("p > b")].slice(1).map((b) => b.textContent)).toEqual(["위키/a.md", "위키/b.md", "위키/c.md", "위키/d.md"]);
  });

  it("finds broken local references in properties and sections, and follows the app's rules for the rest", async () => {
    const files = {
      "위키/a.md": [
        "---", "source:", '  - "[[없음]]"', '  - "[[자료/원본|이름]]"', "  - 자료/표.xlsx", "  - 자료/없는 표.xlsx", '  - "[[KYWA]]"', "  - https://example.com/a", "---",
        "## 출처", "- [원본](../자료/원본.md)", "- [띄어 씀](<../자료/내 문서.pdf>) [인코딩](../자료/%EB%82%B4%20문서.pdf)", "- [끊김](../자료/x.pdf)", "- [맨 위 기준](자료/원본.md)", "- ![[그림.png]]", "- [[없는 그림.png]]", "- `[[코드 안]]` [[원본#제목]]", "- [웹](https://example.com/b) doi:10.1234/abc",
      ].join("\n"),
      "자료/원본.md": "", "자료/기관.md": "",
    };
    const p = await check(files, {}, { others: ["자료/표.xlsx", "자료/내 문서.pdf", "첨부/그림.png"], aliases: { "자료/기관.md": ["KYWA"] } });
    expect(items(p)).toEqual([
      "끊긴 참조: [[없음]] 2번째 줄", "끊긴 참조: 자료/없는 표.xlsx 2번째 줄", "끊긴 참조: [끊김](../자료/x.pdf) 13번째 줄",
      "끊긴 참조 (노트 위치에서는 없음. 노트 폴더 맨 위에서는 있음: 자료/원본.md): [맨 위 기준](자료/원본.md) 14번째 줄", "끊긴 참조: [[없는 그림.png]] 16번째 줄",
    ]);
    expect(p.html()).toContain("웹 주소 3개는 열어 보지 않았습니다");
  });

  it("reads a property link written without quotes", async () => {
    const files = { "위키/a.md": src("[[원본]]"), "위키/b.md": src("[[원본]], [[없음]]"), "위키/c.md": src("[[[원본]], [[없음2]]]"), "위키/d.md": "---\nsource:\n  - [[없음3]]\n---\n", "원본.md": "" };
    expect(items(await check(files)).map((t) => t.replace(/ \d.*$/, ""))).toEqual(["끊긴 참조: [[없음]]", "끊긴 참조: [[없음2]]", "끊긴 참조: [[없음3]]"]);
  });

  it("asks to look at sources that may mean several things, or nothing it can check", async () => {
    const files = {
      "위키/a.md": ["## 출처", "- [[회의록]]", "- 홍길동, 연구 보고서 v1.2", "- 원본", "- [[원본]] 참고", "  - 3쪽 그림", "- [[a]]", "- [폴더](../자료/)", "- [내 PC](C:\\문서\\a.pdf)", "- ![[표.png]]", "이어 쓴 설명"].join("\n"),
      "위키/b.md": src("홍길동 인터뷰"), "원본.md": "", "가/회의록.md": "", "나/다/회의록.md": "", "자료/x.md": "",
    };
    expect(items(await check(files, {}, { others: ["1/표.png", "2/표.png"] }))).toEqual([
      "이름이 같은 것이 2개 (가/회의록.md, 나/다/회의록.md): [[회의록]] 2번째 줄",
      "링크나 주소가 아닌 글: 홍길동, 연구 보고서 v1.2 3번째 줄",
      "링크나 주소가 아닌 글 (같은 이름의 노트: 원본.md): 원본 4번째 줄",
      "이 노트 자신을 가리킴: [[a]] 7번째 줄",
      "파일이 아니라 폴더를 가리킴: [폴더](../자료/) 8번째 줄",
      "노트 폴더 밖의 파일이라 있는지 확인할 수 없음: [내 PC](C:\\문서\\a.pdf) 9번째 줄",
      "이름이 같은 것이 2개 (1/표.png, 2/표.png): ![[표.png]] 10번째 줄",
      "링크나 주소가 아닌 글: 홍길동 인터뷰 2번째 줄",
    ]);
  });
});

describe("source-check plugin: dates", () => {
  const wiki = (reviewed: string, source = "[[원본]]") => `---\nsource: "${source}"\n${reviewed}\n---\n`;
  const rules = { reviewed: "reviewed", days: "90", updated: "updated" };

  it("judges nothing by date when no date rule is set", async () => {
    expect(items(await check({ "위키/a.md": wiki("reviewed: 2020-01-01"), "원본.md": "---\nupdated: 2026-01-01\n---\n" }))).toEqual([]);
  });

  it("finds missing, wrong and overdue review dates", async () => {
    const files = {
      "위키/1.md": wiki("x: 1"), "위키/2.md": wiki("reviewed:"), "위키/3.md": wiki("reviewed: 2026.12.1"), "위키/4.md": wiki("reviewed: 2027-01-01"),
      "위키/5.md": wiki("reviewed: 2026-09-25"), "위키/6.md": wiki("reviewed: 2026-09-24"), "원본.md": "",
    };
    // 90 days after 09-25 is today: the last day in time.
    expect(items(await check(files, { ...rules, updated: "" }))).toEqual([
      '검토일 "reviewed" 없음: (속성 없음)', '검토일 "reviewed" 없음: (빈 값) 3번째 줄', '잘못된 검토일 "reviewed": 2026.12.1 3번째 줄', '검토일 "reviewed"이 오늘보다 뒤: 2027-01-01 3번째 줄', "검토 기한이 1일 지남: 2026-09-24 3번째 줄",
    ]);
  });

  it("asks for a new review only when the source's own date is after it, and lists the sources it can't judge", async () => {
    const files = {
      "위키/a.md": wiki("reviewed: 2026-12-10"), "위키/b.md": wiki("reviewed: 2026-12-20"), "위키/c.md": wiki("reviewed: 2026-12-20 10:00", "[[날짜 없음]] [[표.xlsx]] https://a.b"),
      "원본.md": "---\nupdated: 2026-12-20 18:00\n---\n", "날짜 없음.md": "---\nupdated: 어제\n---\n",
    };
    const p = await check(files, rules, { others: ["표.xlsx"] });
    expect(items(p)).toEqual(["검토(2026-12-10) 뒤 출처가 바뀜(2026-12-20): [[원본]] 2번째 줄"]);
    expect(p.html()).toContain("판단하지 못한 출처 2개: 날짜 없음.md, 표.xlsx");
  });
});

describe("source-check plugin: panel", () => {
  it("filters by kind, changes no note, shows note text as text", async () => {
    const files = { "위키/a.md": src('"[[<img src=x>]]"'), "위키/b.md": "", "위키/c.md": "" };
    const before = { ...files };
    const p = await check(files);
    p.state.broken.add("위키/b.md");
    await p.act("kind", {}, "끊긴 참조");
    expect(items(p)).toEqual(["끊긴 참조: [[<img src=x>]] 2번째 줄"]);
    expect(p.doc().querySelector("img")).toBeNull();
    expect(new DOMParser().parseFromString(cleanPanelHtml(p.html()), "text/html").body.innerHTML).toBe(p.doc().body.innerHTML);
    await p.act("check");
    expect(p.html()).toContain("읽지 못해 점검하지 않은 노트 1개");
    expect(files).toEqual(before);
  });
});
