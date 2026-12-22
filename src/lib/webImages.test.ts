// FR-ATT-06: finding web pictures and replacing them with saved attachments.
import { describe, expect, it } from "vitest";
import { droppedPictureAddress, embedFor, findWebImages, looksLikePicture, minimalChange, pastedPictureAddress, replaceSaved, webImageAt, webImageMarkdown } from "./webImages";

describe("finding web pictures", () => {
  it("finds plain, <…> and titled ones, outside code and properties", () => {
    const text = [
      "---",
      "cover: ![](https://a.com/p.png)",
      "---",
      "![로고](https://a.com/logo.png) 글 ![](<https://a.com/공백 있는.jpg>)",
      "`![](https://a.com/code.png)`",
      "```",
      "![](https://a.com/fence.png)",
      "```",
      '![설명](http://b.com/x.gif "제목") ![[첨부/a.png]] ![](첨부/b.png) [링크](https://a.com/c.png)',
    ].join("\n");
    const found = findWebImages(text);
    expect(found.map((f) => [f.alt, f.url])).toEqual([
      ["로고", "https://a.com/logo.png"],
      ["", "https://a.com/공백 있는.jpg"],
      ["설명", "http://b.com/x.gif"],
    ]);
    for (const f of found) expect(text.slice(f.from, f.to)).toBe(f.token);
    expect(webImageAt(text, found[0].from + 3)?.url).toBe("https://a.com/logo.png");
    expect(webImageAt(text, 0)).toBeNull();
  });

  it("only real Markdown images: not indented code, escaped examples, code spans or raw HTML", () => {
    const text = [
      "예문:",
      "",
      "    ![](https://example.invalid/indented.png)",
      "",
      "\\![example](https://example.invalid/sample.png) 이스케이프",
      "``![](https://example.invalid/span.png)`` 와 `a` ![](https://example.invalid/real.png)",
      "~~~",
      "![](https://example.invalid/tilde.png)",
      "~~~",
      "<!-- ![](https://example.invalid/comment.png) -->",
      "- 목록",
      "",
      "      ![](https://example.invalid/list-code.png)",
      "",
      "| 표 |",
      "| --- |",
      "| ![](https://example.invalid/cell.png) |",
      "[![](https://example.invalid/linked.png)](https://example.invalid/page)",
    ].join("\n");
    expect(findWebImages(text).map((f) => f.url)).toEqual([
      "https://example.invalid/real.png",
      "https://example.invalid/cell.png",
      "https://example.invalid/linked.png",
    ]);
    // Replacing everything that was found leaves the examples byte for byte.
    const found = findWebImages(text);
    const saved = new Map(found.map((f) => [f.url, "첨부/" + f.url.split("/").pop()]));
    const r = replaceSaved(text, found, saved);
    expect(r.done).toHaveLength(3);
    expect(r.text).toContain("    ![](https://example.invalid/indented.png)\n");
    expect(r.text).toContain("\\![example](https://example.invalid/sample.png) 이스케이프");
    expect(r.text).toContain("      ![](https://example.invalid/list-code.png)");
    expect(r.text).toContain("<!-- ![](https://example.invalid/comment.png) -->");
    expect(r.text.replace(/!\[\[첨부\/(real|cell|linked)\.png\]\]/g, "")).toBe(
      text.replace(/!\[\]\(https:\/\/example\.invalid\/(real|cell|linked)\.png\)/g, ""),
    );
  });

  it("finds a picture whose description has brackets (news captions)", () => {
    const text = "![현수막.[사진｜포토]](https://a.com/1.jpg?type=w860)\n\n![[그래픽 | 신문, 사진｜포토]](https://a.com/2.jpg) ![[첨부/a.png]] ![](https://a.com/3.jpg)";
    const found = findWebImages(text);
    expect(found.map((f) => f.url)).toEqual(["https://a.com/1.jpg?type=w860", "https://a.com/2.jpg", "https://a.com/3.jpg"]);
    const r = replaceSaved(text, found, new Map(found.map((f, i) => [f.url, `첨부/${i + 1}.jpg`])));
    expect(r.text).toBe("![[첨부/1.jpg|현수막. 사진｜포토]]\n\n![[첨부/2.jpg|그래픽   신문, 사진｜포토]] ![[첨부/a.png]] ![[첨부/3.jpg]]");
  });

  it("a picture that has since landed in code is not replaced there", () => {
    const token = "![](https://example.invalid/a.png)";
    const before = `글 ${token}`;
    const [t] = findWebImages(before);
    const saved = new Map([[t.url, "첨부/a.png"]]);
    // Meanwhile the user indented it into a code block, and wrote it in a code span elsewhere.
    for (const now of [`글\n\n    ${token}`, `\`${token}\` 와 \\${token}`, "```\n" + before + "\n```"]) {
      const r = replaceSaved(now, [t], saved);
      expect(r.text).toBe(now);
      expect(r.missing).toHaveLength(1);
    }
    // Moved but still a picture: found at its new place.
    expect(replaceSaved(`앞에 글을 더 씀 ${token}`, [t], saved).text).toBe("앞에 글을 더 씀 ![[첨부/a.png]]");
  });

  it("tells picture addresses by their ending", () => {
    expect(looksLikePicture("https://a.com/x/사진.JPG?type=w773#a")).toBe(true);
    expect(looksLikePicture("http://a.com/a.webp")).toBe(true);
    expect(looksLikePicture("https://a.com/page.html")).toBe(false);
    // SVG is never taken, so pasting its address is just a paste.
    expect(looksLikePicture("https://a.com/logo.svg")).toBe(false);
    expect(pastedPictureAddress("https://a.com/logo.svg")).toBeNull();
    expect(looksLikePicture("file:///C:/a.png")).toBe(false);
    expect(looksLikePicture("javascript:alert(1)//.png")).toBe(false);
    expect(pastedPictureAddress("  https://a.com/a.png\n")).toBe("https://a.com/a.png");
    expect(pastedPictureAddress("보세요 https://a.com/a.png")).toBeNull();
    expect(pastedPictureAddress("https://a.com/")).toBeNull();
  });

  it("reads a picture dragged from a web page", () => {
    expect(droppedPictureAddress('<meta charset="utf-8"><img alt="x" src="https://a.com/i?id=1&amp;s=2">', "https://a.com/page")).toBe("https://a.com/i?id=1&s=2");
    expect(droppedPictureAddress("", "# comment\r\nhttps://a.com/b.gif")).toBe("https://a.com/b.gif");
    expect(droppedPictureAddress("<img src='data:image/png;base64,AAA'>", "https://a.com/page")).toBeNull();
    expect(droppedPictureAddress("<b>글</b>", "https://a.com/page")).toBeNull();
  });
});

describe("replacing with the saved attachment", () => {
  it("keeps the description, drops a bare number, and writes odd addresses safely", () => {
    expect(embedFor("첨부/a.png", "로고")).toBe("![[첨부/a.png|로고]]");
    expect(embedFor("첨부/a.png", "a|b[c]")).toBe("![[첨부/a.png|a b c]]");
    expect(embedFor("첨부/a.png", "300")).toBe("![[첨부/a.png]]");
    expect(webImageMarkdown("https://a.com/a b.png")).toBe("![](<https://a.com/a b.png>)");
    expect(webImageMarkdown("https://a.com/a.png")).toBe("![](https://a.com/a.png)");
  });

  it("changes only the saved ones, byte for byte elsewhere", () => {
    const text = "첫 줄\r\n![a](https://a.com/1.png) 그리고 ![b](https://a.com/2.png)\r\n끝 ![a](https://a.com/1.png)";
    const targets = findWebImages(text);
    const r = replaceSaved(text, targets, new Map([["https://a.com/1.png", "첨부/1.png"]]));
    expect(r.text).toBe("첫 줄\r\n![[첨부/1.png|a]] 그리고 ![b](https://a.com/2.png)\r\n끝 ![[첨부/1.png|a]]");
    expect(r.done).toHaveLength(2);
    expect(r.missing).toEqual([]);
  });

  it("finds a target that moved, and leaves one that is gone", () => {
    const text = "![](https://a.com/1.png)\n![](https://a.com/2.png)";
    const targets = findWebImages(text);
    const edited = "새 줄\n![](https://a.com/1.png)\n지움";
    const r = replaceSaved(edited, targets, new Map([["https://a.com/1.png", "첨부/1.png"], ["https://a.com/2.png", "첨부/2.png"]]));
    expect(r.text).toBe("새 줄\n![[첨부/1.png]]\n지움");
    expect(r.missing.map((m) => m.url)).toEqual(["https://a.com/2.png"]);
  });

  it("a pasted bare address is replaced where it was pasted", () => {
    const url = "https://a.com/a.png";
    const text = `${url} 앞에 같은 주소 ${url}`;
    const at = text.lastIndexOf(url);
    const r = replaceSaved(text, [{ from: at, to: at + url.length, token: url, alt: "", url }], new Map([[url, "첨부/a.png"]]));
    expect(r.text).toBe(`${url} 앞에 같은 주소 ![[첨부/a.png]]`);
  });

  it("a picture wrapped in a link keeps the link", () => {
    const text = "[![배너](https://a.com/b.png)](https://a.com/go)";
    const r = replaceSaved(text, findWebImages(text), new Map([["https://a.com/b.png", "첨부/b.png"]]));
    expect(r.text).toBe("[![[첨부/b.png|배너]]](https://a.com/go)");
  });

  it("minimal change touches only the differing middle", () => {
    expect(minimalChange("abcXYdef", "abcZdef")).toEqual({ from: 3, to: 5, insert: "Z" });
    expect(minimalChange("same", "same")).toEqual({ from: 4, to: 4, insert: "" });
  });
});
