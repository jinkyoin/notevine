// SCR-31 목차 패널(FR-EDT-13)이 가운데 편집기에 닿는 연결점. 가운데(주) 편집기만 자신을 알리고,
// 나란히 보기 오른쪽 창은 알리지 않는다. 목차 패널과 제목 접기 명령이 이것을 쓴다.
import type { EditorView } from "@codemirror/view";
import { create } from "zustand";

export interface OutlineHost {
  /** The note shown. */
  path: string;
  /** The editor (also while read mode shows the note: it stays loaded underneath). */
  view: EditorView;
  /** The element that scrolls the note (`.editor`). */
  scroller: HTMLElement;
  /** The title and format bar pinned at the top of `scroller`: what covers the note's first lines. */
  pinned: () => HTMLElement | null;
  /** Whether the note is shown in read mode. */
  readMode: () => boolean;
}

export const useOutlineHost = create<{ host: OutlineHost | null }>(() => ({ host: null }));

/** Registers the main editor; returns the call that takes it back off. */
export function setOutlineHost(host: OutlineHost): () => void {
  useOutlineHost.setState({ host });
  return () => {
    if (useOutlineHost.getState().host === host) useOutlineHost.setState({ host: null });
  };
}

/** The main editor, when one is open. */
export const outlineHost = () => useOutlineHost.getState().host;

/** The read view's top-level headings (not those inside embedded notes, quotes or callouts). */
export function readHeadings(host: OutlineHost): HTMLElement[] {
  const box = host.scroller.querySelector(".note-view");
  return box ? [...box.querySelectorAll<HTMLElement>(":scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6")] : [];
}

/** Height of what is pinned over the top of the note. */
export const pinnedHeight = (host: OutlineHost) => host.pinned()?.offsetHeight ?? 0;
