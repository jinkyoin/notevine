// 오른쪽 패널(SCR-02)에서 고른 탭과 접은 칸. 이 PC의 앱 설정으로만 두고 노트 폴더·노트 파일에는 쓰지 않는다.
import { create } from "zustand";

export const PANEL_TABS = ["info", "links", "history", "plugins"] as const;
export type PanelTab = (typeof PANEL_TABS)[number];

const KEY = "nv.rightPanel";

interface Prefs {
  tab: PanelTab;
  /** Sections folded to their title: "props", "outline", "backlinks", "ai", "plugin:<id>". */
  folded: string[];
}

function load(): Prefs {
  try {
    const p = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Prefs> | null;
    return {
      tab: PANEL_TABS.find((t) => t === p?.tab) ?? "info",
      folded: Array.isArray(p?.folded) ? p.folded.filter((f) => typeof f === "string") : [],
    };
  } catch {
    return { tab: "info", folded: [] };
  }
}

interface RightPanelState extends Prefs {
  setTab(tab: PanelTab): void;
  setFolded(id: string, folded: boolean): void;
  /** Shows a section: its tab is picked (the AI assistant is in none) and it is unfolded. */
  reveal(id: string, tab?: PanelTab): void;
}

export const useRightPanel = create<RightPanelState>((set, get) => {
  const save = (p: Partial<Prefs>) => {
    set(p);
    try {
      const { tab, folded } = get();
      localStorage.setItem(KEY, JSON.stringify({ tab, folded }));
    } catch {
      // Private mode or full storage: kept for this run only.
    }
  };
  return {
    ...load(),
    setTab: (tab) => save({ tab }),
    setFolded: (id, folded) => save({ folded: [...get().folded.filter((f) => f !== id), ...(folded ? [id] : [])] }),
    reveal: (id, tab) => save({ tab: tab ?? get().tab, folded: get().folded.filter((f) => f !== id) }),
  };
});

/** A plugin's section, shown because the user ran its command. */
export function revealPlugin(id: string) {
  useRightPanel.getState().reveal(`plugin:${id}`, "plugins");
  // After the panel renders.
  setTimeout(() => document.querySelector(`.plugin-panel[data-plugin="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest" }), 0);
}
