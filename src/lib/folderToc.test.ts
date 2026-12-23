// @vitest-environment jsdom
// '폴더 목차' 플러그인(plugins/folder-toc, FR-EXT-02)을 가짜 notevine으로 돌린다: 링크 표기, 표시 밖의 글 보존.
import { describe, expect, it } from "vitest";
import code from "../../plugins/folder-toc/main.js?raw";

function run(files: Record<string, string>, active: string | null = null, others?: string[]) {
  const commands: Record<string, () => Promise<void>> = {};
  const events: Record<string, (p: string | null) => Promise<void>> = {};
  const menu: Record<string, (f: string) => Promise<void>> = {};
  const toasts: string[] = [];
  let html = "";
  let act: (a: string, arg: string, v: Record<string, unknown>) => Promise<void> = async () => {};
  const notevine = {
    notes: {
      list: async () => Object.keys(files).map((path) => ({ path, title: path })),
      read: async (p: string) => files[p],
      active: async () => active,
      write: async (p: string, t: string) => void (files[p] = t),
      create: async (f: string, n: string, t: string) => ((files[`${f ? f + "/" : ""}${n}.md`] = t), n),
    },
    ...(others && { files: { list: async () => others.map((path) => ({ path })) } }),
    panel: { show: async () => {}, set: async (h: string) => void (html = h), onAction: (f: typeof act) => void (act = f) },
    ui: { toast: async (t: string) => void toasts.push(t) },
    on: (e: string, f: (p: string | null) => Promise<void>) => void (events[e] = f),
    folderMenu: { add: (c: { id: string; run: (f: string) => Promise<void> }) => void (menu[c.id] = c.run) },
    commands: { add: (c: { id: string; run: () => Promise<void> }) => void (commands[c.id] = c.run) },
  };
  new Function("notevine", code)(notevine);
  const selected = () => new DOMParser().parseFromString(html, "text/html").querySelector("select")!.value;
  return { commands, events, menu, selected, toasts, html: () => html, act: (a: string, folder?: string) => act(a, "", { folder }) };
}

describe("folder-toc plugin", () => {
  it("selects the folder picked in the tree, and keeps it after making the note", async () => {
    const p = run({ "일/가.md": "", "일/하위/나.md": "", "밖.md": "" }, "일/가.md");
    await p.events["note-open"]("일/가.md");
    expect(p.selected()).toBe("일");
    await p.events["folder-select"]("일/하위");
    expect(p.selected()).toBe("일/하위");
    await p.act("make", "일/하위");
    expect(p.selected()).toBe("일/하위");
    await p.events["folder-select"]("빈 폴더");
    expect(p.selected()).toBe("빈 폴더");
    // Another note opened: back to its folder.
    await p.events["note-open"]("일/가.md");
    expect(p.selected()).toBe("일");
  });

  it("makes the note in the folder whose menu was used, whatever note is open", async () => {
    const files: Record<string, string> = { "일/가.md": "", "일/하위/나.md": "" };
    const p = run(files, "일/가.md");
    await p.menu.make("일/하위");
    expect(files["일/하위/하위 목차.md"]).toContain("[[일/하위/나|나]]");
    expect(files["일/일 목차.md"]).toBeUndefined();
    expect(p.selected()).toBe("일/하위");
  });

  it("draws the panel again when the same folder is picked twice (its box may have been changed by hand)", async () => {
    const p = run({ "일/가.md": "" });
    await p.events["folder-select"]("일");
    const before = p.html();
    await p.events["folder-select"]("일");
    expect(p.html()).not.toBe(before);
  });

  it("links notes by path, notes in subfolders under the folder's name", async () => {
    const files = { "일/나.md": "", "일/가.md": "", "일/_안내.md": "", "일/하위/v1.2.md": "", "일/하위/a [1]#b.md": "", "다른/가.md": "" };
    await run(files).act("make", "일");
    const text = (files as Record<string, string>)["일/일 목차.md"];
    expect(text.split("\n").filter((l) => l.trim().startsWith("- "))).toEqual([
      "- [[일/가|가]]",
      "- [[일/나|나]]",
      "- **하위**",
      "  - [a (1)#b](%ED%95%98%EC%9C%84/a%20%5B1%5D%23b.md)",
      "  - [[일/하위/v1.2.md|v1.2]]",
    ]);
  });

  it("links other files below the notes, with their extension; not those a link can't open or Office leaves behind", async () => {
    const files: Record<string, string> = { "일/나.md": "", "일/하위/다.md": "" };
    const others = ["일/견적서.xlsx", "일/가.pdf", "일/자료 [1].hwp", "일/README", "일/~$견적서.xlsx", "일/Thumbs.db", "일/그림/a.png", "밖.pdf"];
    const p = run(files, null, others);
    await p.act("make", "일");
    expect(files["일/일 목차.md"].split("\n").filter((l) => l.trim().startsWith("- "))).toEqual([
      "- [[일/나|나]]",
      "- [[일/가.pdf|가.pdf]]",
      "- [[일/견적서.xlsx|견적서.xlsx]]",
      "- [자료 (1).hwp](%EC%9E%90%EB%A3%8C%20%5B1%5D.hwp)",
      "- **그림**",
      "  - [[일/그림/a.png|a.png]]",
      "- **하위**",
      "  - [[일/하위/다|다]]",
    ]);
    // A folder with files only gets a contents note too; at the top a file is linked by its name.
    await p.act("make", "일/그림");
    expect(files["일/그림/그림 목차.md"]).toContain("[[일/그림/a.png|a.png]]");
    await p.act("make", "");
    expect(files["전체 목차.md"]).toContain("- [[밖.pdf]]");
  });

  it("rewrites only what is between the marks, and is quiet when nothing changed", async () => {
    const files: Record<string, string> = { "일/가.md": "", "일/$&.md": "" };
    const p = run(files, "일/가.md");
    await p.commands.make();
    files["일/일 목차.md"] = files["일/일 목차.md"].replace("# 일 목차\n", "# 일 목차\n\n내가 쓴 글\n") + "\n끝에 쓴 글\n";
    files["일/새 노트.md"] = "";
    await p.commands.make();
    const text = files["일/일 목차.md"];
    expect(text).toContain("내가 쓴 글");
    expect(text.endsWith("\n끝에 쓴 글\n")).toBe(true);
    expect(text).toContain("[[일/새 노트|새 노트]]");
    expect(text).toContain("[[일/$&|$&]]");
    expect(text.match(/목차 시작/g)).toHaveLength(1);
    await p.commands.make();
    expect(p.toasts[p.toasts.length - 1]).toContain("이미 최신");
    expect(files["일/일 목차.md"]).toBe(text);
  });

  it("adds the list below a note of that name the user wrote; refresh all leaves it alone", async () => {
    const files: Record<string, string> = { "일/가.md": "", "일/일 목차.md": "내 목차" };
    const p = run(files);
    await p.act("all");
    expect(files["일/일 목차.md"]).toBe("내 목차");
    await p.act("make", "일");
    expect(files["일/일 목차.md"]).toMatch(/^내 목차\n\n<!-- 목차 시작/);
  });

  it("a folder above links to the new contents note instead of listing its notes", async () => {
    const files: Record<string, string> = { "일/하위/가.md": "", "일/나.md": "" };
    const p = run(files);
    await p.act("make", "일");
    await p.act("make", "일/하위");
    expect(files["일/일 목차.md"]).toContain("- [[일/하위/하위 목차|하위 목차]]");
    expect(files["일/일 목차.md"]).not.toContain("일/하위/가");
  });
});
