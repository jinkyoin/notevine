// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { drawRichBlocks } from "./richBlocks";

describe("drawRichBlocks mermaid", () => {
  it("leaves no mermaid error picture behind for a broken diagram, only our notice", async () => {
    document.body.innerHTML = "";
    const root = document.createElement("div");
    root.innerHTML = '<div data-mermaid><pre><code>graph TD\n  A --> B --> --> ((</code></pre></div>';
    document.body.append(root);

    await drawRichBlocks(root, () => true);

    // Mermaid's default error picture ("Syntax error in text") must not be left anywhere in the page.
    expect(document.body.textContent).not.toContain("Syntax error in text");
    expect(document.querySelector('[id^="dnv-mermaid-"], [id^="nv-mermaid-"]')).toBeNull();
    // The source code stays visible and our notice carries mermaid's first error line.
    const block = root.querySelector("[data-mermaid]")!;
    expect(block.querySelector("code")?.textContent).toContain("A --> B");
    const notice = block.querySelector(".mermaid-error");
    expect(notice?.textContent).toMatch(/^다이어그램을 그리지 못했습니다: .+/);
    expect(notice?.textContent).toMatch(/line \d+/i);
  }, 60_000); // Loading Mermaid in jsdom takes several seconds.
});
