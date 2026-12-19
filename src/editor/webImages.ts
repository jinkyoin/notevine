// 웹 그림을 첨부로 받기 (FR-ATT-06, SCR-04): 커서가 없는 줄의 `![](https://…)` 뒤에 [첨부로 받기]
// 단추를 두고, 그림 주소를 붙여 넣거나 웹 페이지의 그림을 끌어 놓으면 받는다.
// 노트를 열 때 저절로 받지 않는다. 단추는 화면에만 있고 노트 글은 바꾸지 않는다.
import { syntaxTree } from "@codemirror/language";
import { type Extension, type Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { tx } from "../i18n";
import { droppedPictureAddress, minimalChange, pastedPictureAddress, webImageMarkdown, webImageToken, type WebImage } from "../lib/webImages";
import { composingStep, frontmatterEnd } from "./livePreview";

export interface WebImageEnv {
  /** The note's path; the edit is dropped if the editor shows another note by then. */
  path(): string;
  /** May the note be changed now (not read-only, not being saved over). */
  allowed(): boolean;
  /** Fetch these pictures and point them at the saved files. */
  fetch(targets: WebImage[], edit: ViewEdit, opts?: { allowHttp?: boolean }): void;
  /** Ask whether a pasted picture address should be fetched: true = fetch. */
  askPaste(url: string): Promise<boolean>;
}

/** What `fetch` gets to read and change the note in this editor. */
export interface ViewEdit {
  text(): string;
  alive(): boolean;
  apply(fn: (text: string) => string): void;
}

export function viewEdit(view: EditorView, path: () => string): ViewEdit {
  const p = path();
  return {
    text: () => view.state.doc.toString(),
    alive: () => view.dom.isConnected && path() === p,
    apply: (fn) => {
      const cur = view.state.doc.toString();
      const next = fn(cur);
      if (next !== cur) view.dispatch({ changes: minimalChange(cur, next), userEvent: "input.attach" });
    },
  };
}

class FetchButton extends WidgetType {
  constructor(readonly target: WebImage) {
    super();
  }
  eq(o: FetchButton) {
    return o.target.from === this.target.from && o.target.token === this.target.token;
  }
  toDOM() {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "cm-webimg-fetch";
    b.textContent = tx("첨부로 받기");
    b.title = tx("이 웹 그림을 받아 첨부 폴더에 저장하고 링크를 첨부로 바꿉니다");
    b.dataset.from = String(this.target.from);
    return b;
  }
  ignoreEvent() {
    return false;
  }
}

function activeLines(view: EditorView): Set<number> {
  const lines = new Set<number>();
  const doc = view.state.doc;
  for (const r of view.state.selection.ranges) {
    for (let n = doc.lineAt(r.from).number; n <= doc.lineAt(r.to).number; n++) lines.add(n);
  }
  return lines;
}

function build(view: EditorView): { deco: DecorationSet; targets: Map<number, WebImage> } {
  const out: Range<Decoration>[] = [];
  const targets = new Map<number, WebImage>();
  if (view.state.readOnly) return { deco: Decoration.none, targets };
  const active = activeLines(view);
  const fmEnd = frontmatterEnd(view.state);
  const doc = view.state.doc;
  // Image nodes of the editor's own parse: the same rule as findWebImages (no code, no escapes).
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from: Math.max(from, fmEnd),
      to,
      enter: (n) => {
        if (n.name !== "Image" || n.from < fmEnd || targets.has(n.from)) return;
        if (active.has(doc.lineAt(n.from).number) || active.has(doc.lineAt(n.to).number)) return;
        const t = webImageToken(doc.sliceString(n.from, n.to), n.from);
        if (!t) return;
        targets.set(t.from, t);
        out.push(Decoration.widget({ widget: new FetchButton(t), side: 1 }).range(t.to));
      },
    });
  }
  return { deco: Decoration.set(out, true), targets };
}

export function webImages(env: WebImageEnv): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      targets: Map<number, WebImage>;
      composed = false;
      constructor(view: EditorView) {
        ({ deco: this.decorations, targets: this.targets } = build(view));
      }
      update(u: ViewUpdate) {
        const step = composingStep(u, this);
        if (step === "skip") return;
        if (step === "rebuild" || u.docChanged || u.selectionSet || u.viewportChanged) {
          ({ deco: this.decorations, targets: this.targets } = build(u.view));
        }
      }
    },
    {
      decorations: (v) => v.decorations,
      eventHandlers: {
        mousedown(e) {
          // The button must not move the cursor onto its line (that would hide it).
          if ((e.target as HTMLElement).closest?.(".cm-webimg-fetch")) {
            e.preventDefault();
            return true;
          }
          return false;
        },
        click(e, view) {
          const b = (e.target as HTMLElement).closest?.(".cm-webimg-fetch") as HTMLElement | null;
          if (!b) return false;
          e.preventDefault();
          const t = this.targets.get(Number(b.dataset.from));
          if (t && env.allowed()) env.fetch([t], viewEdit(view, env.path));
          return true;
        },
      },
    },
  );

  const handlers = EditorView.domEventHandlers({
    paste(e, view) {
      if (view.composing || !env.allowed()) return false;
      const dt = e.clipboardData;
      // A picture itself on the clipboard is the attachments extension's.
      if (!dt || [...dt.items].some((i) => i.kind === "file")) return false;
      const url = pastedPictureAddress(dt.getData("text/plain"));
      if (!url) return false;
      e.preventDefault();
      // Pasted as usual first, so declining (or a failure) leaves the address as pasted.
      const sel = view.state.selection.main;
      view.dispatch({ changes: { from: sel.from, to: sel.to, insert: url }, selection: { anchor: sel.from + url.length }, userEvent: "input.paste" });
      const target: WebImage = { from: sel.from, to: sel.from + url.length, token: url, alt: "", url };
      const edit = viewEdit(view, env.path);
      void env.askPaste(url).then((yes) => {
        if (yes && edit.alive()) env.fetch([target], edit, { allowHttp: /^http:/i.test(url) });
      });
      return true;
    },
    drop(e, view) {
      const dt = e.dataTransfer;
      if (!dt || e.defaultPrevented || !env.allowed() || dt.files.length || dt.types.includes("application/x-notevine-path")) return false;
      const url = droppedPictureAddress(dt.getData("text/html"), dt.getData("text/uri-list"));
      if (!url) return false;
      e.preventDefault();
      // Dropping a picture is the choice: it is put in as a web picture and fetched at once.
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }, false) ?? view.state.selection.main.head;
      const line = view.state.doc.lineAt(pos);
      const md = webImageMarkdown(url);
      const before = pos > line.from ? "\n" : "";
      const after = pos < line.to ? "\n" : "";
      const at = pos + before.length;
      view.dispatch({ changes: { from: pos, insert: before + md + after }, selection: { anchor: at + md.length }, userEvent: "input.drop" });
      view.focus();
      env.fetch([{ from: at, to: at + md.length, token: md, alt: "", url }], viewEdit(view, env.path));
      return true;
    },
  });

  return [
    plugin,
    handlers,
    EditorView.baseTheme({
      ".cm-webimg-fetch": {
        marginLeft: "6px",
        padding: "0 6px",
        font: "inherit",
        fontSize: "11px",
        lineHeight: "18px",
        color: "var(--muted)",
        background: "transparent",
        border: "1px solid var(--border)",
        borderRadius: "3px",
        cursor: "pointer",
        verticalAlign: "baseline",
      },
      ".cm-webimg-fetch:hover": { color: "var(--text)", borderColor: "var(--muted)", background: "var(--bg-hover)" },
    }),
  ];
}
