// @vitest-environment jsdom
// FR-ATT-06: the [첨부로 받기] button, pasting a picture address and dropping a web picture.
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { forceParsing } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { webImages, type ViewEdit, type WebImageEnv } from "./webImages";
import { findWebImages, type WebImage } from "../lib/webImages";

const noRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

let view: EditorView;
let answer = true;
const fetched: { targets: WebImage[]; edit: ViewEdit; opts?: { allowHttp?: boolean } }[] = [];
const env: WebImageEnv = {
  path: () => "a.md",
  allowed: () => true,
  fetch: (targets, edit, opts) => void fetched.push({ targets, edit, opts }),
  askPaste: vi.fn(async () => answer),
};

function open(doc: string, cursor = 0) {
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc, selection: { anchor: cursor }, extensions: [markdown({ base: markdownLanguage }), webImages(env)] }),
  });
  forceParsing(view, view.state.doc.length);
  view.dispatch({}); // decorations after parsing
}
const text = () => view.state.doc.toString();
const buttons = () => [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-webimg-fetch")];

function paste(data: Record<string, string>, files = false) {
  const e = new Event("paste", { bubbles: true, cancelable: true });
  const items = [...Object.keys(data).map((type) => ({ kind: "string", type })), ...(files ? [{ kind: "file", type: "image/png" }] : [])];
  Object.defineProperty(e, "clipboardData", { value: { items, getData: (t: string) => data[t] ?? "" } });
  view.contentDOM.dispatchEvent(e);
  return e;
}
function drop(data: Record<string, string>) {
  const e = new Event("drop", { bubbles: true, cancelable: true });
  Object.assign(e, { clientX: 0, clientY: 0 });
  Object.defineProperty(e, "dataTransfer", { value: { files: [], types: Object.keys(data), getData: (t: string) => data[t] ?? "" } });
  view.contentDOM.dispatchEvent(e);
  return e;
}

afterEach(() => {
  view.destroy();
  document.body.replaceChildren();
  fetched.length = 0;
  answer = true;
  vi.clearAllMocks();
});

describe("web pictures in the editor", () => {
  it("shows a button after web pictures on lines without the cursor, not in code", () => {
    const doc = "커서\n![로고](https://a.com/logo.png) ![](첨부/a.png)\n`![](https://a.com/code.png)`";
    open(doc);
    expect(buttons()).toHaveLength(1);
    expect(text()).toBe(doc); // the button is on screen only
    buttons()[0].dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    buttons()[0].click();
    expect(fetched).toHaveLength(1);
    expect(fetched[0].targets[0]).toMatchObject({ url: "https://a.com/logo.png", alt: "로고", token: "![로고](https://a.com/logo.png)" });
    // The edit given to fetch changes this editor's note.
    fetched[0].edit.apply((t) => t.replace("![로고](https://a.com/logo.png)", "![[첨부/logo.png|로고]]"));
    expect(text()).toBe("커서\n![[첨부/logo.png|로고]] ![](첨부/a.png)\n`![](https://a.com/code.png)`");
    expect(fetched[0].edit.alive()).toBe(true);
  });

  it("no button for indented code or an escaped example, the same as the note-wide command", () => {
    const doc = [
      "커서",
      "",
      "    ![](https://example.invalid/indented.png)",
      "",
      "\\![example](https://example.invalid/sample.png)",
      "![진짜](https://example.invalid/real.png)",
    ].join("\n");
    open(doc);
    expect(buttons()).toHaveLength(1);
    buttons()[0].click();
    expect(fetched[0].targets.map((t) => t.url)).toEqual(["https://example.invalid/real.png"]);
    expect(findWebImages(doc).map((t) => t.url)).toEqual(["https://example.invalid/real.png"]);
  });

  it("no button on the cursor's line", () => {
    open("![](https://a.com/logo.png)", 3);
    expect(buttons()).toHaveLength(0);
  });

  it("a pasted picture address is pasted as usual, then fetched if the user says so", async () => {
    open("앞 ");
    view.dispatch({ selection: { anchor: 2 } });
    const e = paste({ "text/plain": "https://a.com/x.png" });
    expect(e.defaultPrevented).toBe(true);
    expect(text()).toBe("앞 https://a.com/x.png");
    await vi.waitFor(() => expect(fetched).toHaveLength(1));
    expect(fetched[0].targets[0]).toMatchObject({ from: 2, token: "https://a.com/x.png", url: "https://a.com/x.png" });
    expect(fetched[0].opts).toEqual({ allowHttp: false });
  });

  it("declining keeps the pasted address only", async () => {
    answer = false;
    open("");
    paste({ "text/plain": "http://a.com/x.png" });
    await Promise.resolve();
    await Promise.resolve();
    expect(text()).toBe("http://a.com/x.png");
    expect(fetched).toHaveLength(0);
  });

  it("other pastes are left to the editor", () => {
    open("");
    paste({ "text/plain": "https://a.com/page" });
    paste({ "text/plain": "https://a.com/x.png" }, true);
    expect(env.askPaste).not.toHaveBeenCalled();
    expect(fetched).toHaveLength(0);
  });

  it("a picture dropped from a web page goes in and is fetched", () => {
    open("글");
    const e = drop({ "text/html": '<img src="https://a.com/d.webp">', "text/uri-list": "https://a.com/page" });
    expect(e.defaultPrevented).toBe(true);
    expect(text()).toContain("![](https://a.com/d.webp)");
    expect(fetched[0].targets[0].token).toBe("![](https://a.com/d.webp)");
    const t = fetched[0].targets[0];
    expect(text().slice(t.from, t.to)).toBe(t.token);
    expect(drop({ "text/uri-list": "https://a.com/page" }).defaultPrevented).toBe(false);
  });
});
