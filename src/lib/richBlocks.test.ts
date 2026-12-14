// @vitest-environment jsdom
import mermaid from "mermaid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { drawRichBlocks } from "./richBlocks";

// Loading Mermaid in jsdom takes several seconds.
const SLOW = 60_000;

function mermaidBlock(source: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = '<div data-mermaid><pre><code></code></pre></div>';
  root.querySelector("code")!.textContent = source;
  document.body.append(root);
  return root;
}

function leftovers() {
  return document.querySelector('[id^="dnv-mermaid-"], [id^="nv-mermaid-"]');
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("drawRichBlocks mermaid", () => {
  it("leaves no mermaid error picture behind for a broken diagram, only our notice", async () => {
    const root = mermaidBlock("graph TD\n  A --> B --> --> ((");

    await drawRichBlocks(root, () => true);

    // Mermaid's default error picture ("Syntax error in text") must not be left anywhere in the page.
    expect(document.body.textContent).not.toContain("Syntax error in text");
    expect(leftovers()).toBeNull();
    // The source code stays visible and our notice carries mermaid's first error line.
    const block = root.querySelector("[data-mermaid]")!;
    expect(block.querySelector("code")?.textContent).toContain("A --> B");
    const notice = block.querySelector(".mermaid-error");
    expect(notice?.textContent).toMatch(/^다이어그램을 그리지 못했습니다: .+/);
    expect(notice?.textContent).toMatch(/line \d+/i);
  }, SLOW);

  it("leaves no error picture behind when a diagram parses but fails to draw", async () => {
    // jsdom has no SVG layout (getBBox), so a valid flowchart passes the parser and fails in draw.
    const source = "graph TD\n  A --> B";
    await expect(mermaid.parse(source)).resolves.toBeTruthy();
    const root = mermaidBlock(source);

    await drawRichBlocks(root, () => true);

    const block = root.querySelector("[data-mermaid]")!;
    expect(block.classList.contains("drawn")).toBe(false);
    expect(block.querySelector(".mermaid-error")).not.toBeNull();
    expect(block.querySelector("code")?.textContent).toBe(source);
    expect(document.body.textContent).not.toContain("Syntax error in text");
    expect(leftovers()).toBeNull();
  }, SLOW);

  it("removes scratch elements a failed render leaves under document.body", async () => {
    // A failure Mermaid does not clean up after (e.g. in serializeSvg): its elements stay behind.
    vi.spyOn(mermaid, "render").mockImplementation(async (id: string) => {
      const wrap = document.createElement("div");
      wrap.id = `d${id}`;
      wrap.innerHTML = `<svg id="${id}"></svg>`;
      document.body.append(wrap);
      throw new Error("serialize failed\nmore detail");
    });
    const root = mermaidBlock("graph TD\n  A --> B");

    await drawRichBlocks(root, () => true);

    expect(leftovers()).toBeNull();
    const block = root.querySelector("[data-mermaid]")!;
    expect(block.querySelector(".mermaid-error")?.textContent).toBe("다이어그램을 그리지 못했습니다: serialize failed");
    expect(block.querySelector("code")?.textContent).toBe("graph TD\n  A --> B");
  }, SLOW);
});
