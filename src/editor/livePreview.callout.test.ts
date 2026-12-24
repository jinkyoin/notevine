// @vitest-environment jsdom
// 강조 상자 종류가 바뀌면(FR-EDT-09) 열린 편집기의 상자가 아이콘까지 바로 다시 그려진다.
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { forceParsing } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, expect, it } from "vitest";
import { setCustomCallouts } from "../lib/callout";
import { calloutTypesChanged, livePreview } from "./livePreview";

afterEach(() => setCustomCallouts([]));

it("draws the icon, label and color again when the types change", () => {
  const doc = "글\n\n> [!할 일] 제목\n> 가\n\n> [!할 일]\n> 나";
  const view = new EditorView({ parent: document.body, state: EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage }), livePreview] }) });
  forceParsing(view, doc.length, 5000);
  const heads = () => [...view.dom.querySelectorAll(".cm-callout-head")].map((l) => [/cm-callout-(c-\w+|note)/.exec(l.className)?.[1], l.textContent]);
  expect(heads()).toEqual([["note", "i 제목"], ["note", "i참고"]]);
  setCustomCallouts([{ name: "할 일", icon: "✔", color: "#2f9e44" }]);
  view.dispatch({ effects: calloutTypesChanged.of(null) });
  expect(heads()).toEqual([["c-2f9e44", "✔ 제목"], ["c-2f9e44", "✔할 일"]]);
  setCustomCallouts([]);
  view.dispatch({ effects: calloutTypesChanged.of(null) });
  expect(heads()).toEqual([["note", "i 제목"], ["note", "i참고"]]);
  view.destroy();
});
