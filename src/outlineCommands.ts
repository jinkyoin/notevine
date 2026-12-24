// 목차 패널(SCR-31)과 제목 접기(SCR-04) 명령 (FR-EDT-13·14). appCommands.ts가 함께 등록한다.
import type { Command } from "./commands";
import { useApp } from "./store";
import { outlineHost } from "./lib/outlineHost";
import { useOutlinePrefs } from "./lib/outlinePrefs";
import { useRightPanel } from "./lib/rightPanel";
import { foldAllHeadings, toggleCurrentHeading, unfoldAllHeadings } from "./editor/headingFold";

import { tx } from "./i18n";
const st = () => useApp.getState();
/**
 * The main editor of the open note, in edit mode, with no dialog over it. `palette`: the command
 * palette may be open (it lists the command, and runs it after it has closed).
 */
const editorView = (palette = false) => {
  const s = st();
  const host = outlineHost();
  if (!host || host.path !== s.openPath || s.readMode || s.tableView !== null || s.pdfView || s.canvasView) return null;
  if ((s.modal && !(palette && s.modal === "palette")) || s.quickOpen || s.versionView || s.confirm) return null;
  return host.view;
};

export function outlineCommands(): Command[] {
  const fold = (id: string, title: string, keywords: string, run: (v: NonNullable<ReturnType<typeof editorView>>) => boolean, keys?: string): Command => ({
    id,
    title,
    keywords,
    keys,
    when: () => !!editorView(true),
    run: () => {
      const v = editorView();
      if (v && run(v)) v.focus();
    },
  });
  return [
    {
      id: "view.outline",
      title: tx("목차 패널 보이기/숨기기"),
      keywords: tx("목차 개요 제목 헤딩 outline toc 차례"),
      keys: "Ctrl+Shift+O",
      when: () => !!st().vault,
      run: () => {
        const { open, setOpen } = useOutlinePrefs.getState();
        const { tab, folded, reveal } = useRightPanel.getState();
        // Turning it on shows it: the right panel opens too. On but out of sight (another tab, folded), it is shown first.
        if (!open || !st().rightOpen || tab !== "info" || folded.includes("outline")) {
          setOpen(true);
          reveal("outline", "info");
          st().setPanels({ rightOpen: true });
        } else setOpen(false);
      },
    },
    fold("editor.foldAll", tx("제목 모두 접기"), tx("접기 접어 두기 개요 제목 헤딩 fold collapse"), foldAllHeadings, "Ctrl+Alt+["),
    fold("editor.unfoldAll", tx("제목 모두 펴기"), tx("펴기 펼치기 제목 헤딩 unfold expand"), unfoldAllHeadings, "Ctrl+Alt+]"),
    fold("editor.foldToggle", tx("현재 제목 접기/펴기"), tx("접기 펴기 펼치기 제목 헤딩 fold unfold toggle"), toggleCurrentHeading),
  ];
}
