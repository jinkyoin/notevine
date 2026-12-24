// @vitest-environment jsdom
// '강조 상자 모아 보기' 플러그인(plugins/callout-list, FR-EXT-02)과 앱이 상자를 뽑아 주는 noteCallouts: 읽기 모드가 그리는 상자와 같아야 한다.
import { afterEach, describe, expect, it } from "vitest";
import code from "../../plugins/callout-list/main.js?raw";
import manifest from "../../plugins/callout-list/manifest.json";
import { cleanPanelHtml } from "../plugins";
import { setCustomCallouts } from "./callout";
import { runPlugin, settle } from "./pluginRunner.testutil";
import { noteCallouts, noteToHtml } from "./renderNote";

afterEach(() => setCustomCallouts([]));

const NOTE = [
  "---", "type: 메모", "x: '> [!중요] 속성'", "---",
  "> [!중요] 첫 상자", "> 본문 **굵게**", ">", "> - 목록",
  "", "> 보통 인용문", "",
  "```", "> [!주의] 코드 예시", "```", "",
  "~~~md", "> [!팁] 코드 예시 2", "~~~", "",
  "    > [!질문] 들여 쓴 코드", "",
  "> [!note]- 영어 이름", "",
  "> [!일정] 직접 더한 종류", "> 12월", "",
  "> [!모르는 것]", "",
  "- 목록", "- 항목", "", "  > [!결정] 목록 안", "  > 본문", "",
  "> [!팁] 바깥", "> 글", ">", "> > [!주의] 안쪽", "> > 깊은 글", ">", "> ```", "> > [!질문] 상자 속 코드", "> ```", "",
  "글 속 `> [!중요] 코드`", "<!--", "> [!중요] 주석", "-->",
].join("\n");

describe("noteCallouts", () => {
  it("finds the boxes the read view draws, with their lines, and none in code, properties or comments", () => {
    setCustomCallouts([{ name: "일정", icon: "📅", color: "#2f9e44" }]);
    const found = noteCallouts(NOTE);
    expect(found.map((c) => [c.type, c.title])).toEqual([
      ["중요", "첫 상자"], ["참고", "영어 이름"], ["일정", "직접 더한 종류"], ["참고", ""], ["결정", "목록 안"], ["팁", "바깥"], ["주의", "안쪽"],
    ]);
    // Each line number is where its marker is written.
    const lines = NOTE.split("\n");
    for (const c of found) expect([c.title, /\[!/.test(lines[c.line - 1]) && lines[c.line - 1].includes(c.title)]).toEqual([c.title, true]);
    expect(found[0].text).toBe("본문 **굵게**\n\n- 목록");
    expect(found[2]).toMatchObject({ icon: "📅", text: "12월" });
    const drawn = new DOMParser().parseFromString(noteToHtml(NOTE), "text/html").querySelectorAll(".callout");
    expect([...drawn].map((d) => d.querySelector(".callout-icon")!.textContent)).toEqual(found.map((c) => c.icon));
  });

  it("reads CRLF notes the same", () => {
    expect(noteCallouts(NOTE.replace(/\n/g, "\r\n"))).toEqual(noteCallouts(NOTE));
  });
});

describe("callout-list plugin", () => {
  const files = () => ({
    "일/a.md": "> [!중요] 하나\n> 본문 <b>글</b>\n> 둘째 줄\n\n> [!팁] 둘",
    "일/하위/b.md": "> [!일정] 셋",
    "밖.md": "> [!중요] 밖",
  }) as Record<string, string>;
  const heads = (p: ReturnType<typeof runPlugin>) => [...p.doc().querySelectorAll("div.callout > .callout-title")].map((t) => [...t.childNodes].slice(1, -1).map((n) => n.textContent).join("").trim());
  const paths = (p: ReturnType<typeof runPlugin>) => [...p.doc().querySelectorAll(".callout-path")].map((b) => b.textContent);

  it("asks only to read", () => expect(manifest.permissions).toEqual(["read"]));

  it("shows type, title, text and path of the folder and its subfolders, and changes nothing", async () => {
    setCustomCallouts([{ name: "일정", icon: "📅", color: "#2f9e44" }]);
    const f = files();
    const p = runPlugin(code, f, { active: "일/a.md" });
    await settle();
    await p.commands.collect();
    expect(heads(p)).toEqual(["셋", "하나", "둘"]);
    expect(paths(p)).toEqual(["일/하위/b.md", "일/a.md"]);
    expect([...p.doc().querySelectorAll("div.callout")].map((d) => d.className)).toEqual(["callout callout-c-2f9e44", "callout callout-important", "callout callout-tip"]);
    expect(p.doc().querySelectorAll(".callout-body")[0].textContent).toContain("둘째 줄");
    expect(f).toEqual(files());
    // What the app keeps of the panel is all of it.
    expect(new DOMParser().parseFromString(cleanPanelHtml(p.html()), "text/html").body.innerHTML).toBe(p.doc().body.innerHTML);
    await p.menu.collect("일/하위");
    expect(heads(p)).toEqual(["셋"]);
    await p.act("collect", { folder: "" });
    expect(heads(p)).toHaveLength(4);
  });

  it("filters by type, the app's own and added ones", async () => {
    setCustomCallouts([{ name: "일정", icon: "📅", color: "#2f9e44" }]);
    const p = runPlugin(code, files());
    await settle();
    await p.act("collect");
    const buttons = [...p.doc().querySelectorAll<HTMLButtonElement>('button[data-action="type"]')];
    expect(buttons.map((b) => [b.dataset.arg, b.disabled])).toEqual([
      ["", false], ["중요", false], ["주의", true], ["참고", true], ["팁", false], ["결정", true], ["질문", true], ["아이디어", true], ["일정", false],
    ]);
    await p.act("type", {}, "일정");
    expect(heads(p)).toEqual(["셋"]);
    await p.act("type", {}, "중요");
    expect(heads(p)).toEqual(["밖", "하나"]);
    await p.act("type", {}, "");
    expect(heads(p)).toHaveLength(4);
  });

  it("goes on past a note it can't read, and shows long texts and lists a part at a time", async () => {
    const p = runPlugin(code, { "a.md": `> [!중요] 긴 글\n> ${"가".repeat(400)}끝\n\n` + "> [!팁] t\n\n".repeat(120), "b.md": "> [!팁] b" });
    p.state.broken.add("b.md");
    await settle();
    await p.act("collect");
    expect(p.html()).toContain("읽지 못한 노트 1개");
    expect(heads(p)).toHaveLength(100);
    expect(p.doc().querySelectorAll(".callout-body.cut")).toHaveLength(1);
    await p.act("whole", {}, "0");
    expect(p.doc().querySelectorAll(".callout-body.cut")).toHaveLength(0);
    expect(p.html()).toContain("가끝");
    await p.act("more");
    expect(heads(p)).toHaveLength(121);
  });

  it("clears what was gathered when another folder is picked, not when a note is opened", async () => {
    const p = runPlugin(code, files(), { active: "일/a.md" });
    await settle();
    await p.act("collect");
    expect(heads(p)).toHaveLength(3);
    await p.events["note-open"]("밖.md");
    await p.events["folder-select"]("일");
    expect(heads(p)).toHaveLength(3);
    await p.events["folder-select"]("일/하위");
    expect(p.values().folder).toBe("일/하위");
    expect([heads(p), p.html().includes("강조 상자 3개")]).toEqual([[], false]);
    await p.events["note-open"]("일/a.md");
    expect(p.values().folder).toBe("일");
    // Picked by hand in the panel, then a button of the old list.
    await p.act("collect");
    await p.act("type", { folder: "" }, "팁");
    expect(heads(p)).toEqual([]);
  });

  it("drops a search still running when the folder changes", async () => {
    const p = runPlugin(code, files(), { active: "일/a.md" });
    await settle();
    const search = p.commands.collect();
    await p.events["folder-select"]("일/하위");
    await search;
    expect([p.values().folder, heads(p), p.html().includes("찾고 있습니다")]).toEqual(["일/하위", [], false]);
  });

  it("draws the text as the read view does, with nothing in it to press or load", async () => {
    const body = "**굵게** ==강조== [[노트|링크]] ![[그림.png]] $x^2$\n> - [x] 끝\n> - [ ] 남음\n>\n> <button data-action=\"collect\">누름</button><img src=https://a.b/x.png onerror=x()>";
    const p = runPlugin(code, { "a.md": `> [!팁] *제목*\n> ${body}` });
    await settle();
    await p.act("collect");
    const box = p.doc().querySelector("div.callout")!;
    expect(box.querySelector(".callout-title em")!.textContent).toBe("제목");
    expect(box.querySelector("strong")!.textContent).toBe("굵게");
    expect(box.querySelector("mark")!.textContent).toBe("강조");
    for (const t of ["링크", "[그림.png]", "$x^2$", "☑ 끝", "☐ 남음", "누름"]) expect(box.textContent).toContain(t);
    expect(box.querySelectorAll("button, input, a, img, [data-action]")).toHaveLength(0);
    expect(new DOMParser().parseFromString(cleanPanelHtml(p.html()), "text/html").body.innerHTML).toBe(p.doc().body.innerHTML);
  });

  it("says so when there are none", async () => {
    const p = runPlugin(code, { "a.md": "```\n> [!중요] 예시\n```" });
    await settle();
    await p.act("collect");
    expect(p.html()).toContain("강조 상자를 찾지 못했습니다");
  });
});
