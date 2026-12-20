// SCR-31 목차 패널을 보일지(FR-EDT-13). 이 PC의 앱 설정으로만 두고 노트 폴더·노트 파일에는 쓰지 않는다.
import { create } from "zustand";

const KEY = "nv.outline.open";

function load(): boolean {
  try {
    return localStorage.getItem(KEY) !== "0";
  } catch {
    return true;
  }
}

export const useOutlinePrefs = create<{ open: boolean; setOpen: (open: boolean) => void }>((set) => ({
  open: load(),
  setOpen(open) {
    set({ open });
    try {
      localStorage.setItem(KEY, open ? "1" : "0");
    } catch {
      // Private mode or full storage: shown or hidden for this run only.
    }
  },
}));
