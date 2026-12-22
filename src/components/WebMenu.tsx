// 상단바의 웹에서 가져오기 메뉴 (SCR-02): 웹 페이지 클립(FR-ATT-03)과 노트의 웹 그림 받기(FR-ATT-06).
// 명령 팔레트와 같은 명령을 실행한다. 메뉴를 여는 것만으로는 네트워크에 접속하지 않는다.
import { useEffect, useRef, useState } from "react";
import { runCommand } from "../commands";
import { clipTarget, useApp } from "../store";
import { Icon } from "./Icon";
import { tx } from "../i18n";

export function WebMenu() {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const hasNote = useApp((s) => !!clipTarget(s));

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    // Before the other Esc handlers: closing the menu must not also close the folder view behind it.
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      opener.current?.focus();
    };
    const close = () => setOpen(false);
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", esc, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", away);
      window.removeEventListener("keydown", esc, true);
      window.removeEventListener("blur", close);
    };
  }, [open]);

  const run = (id: string) => {
    setOpen(false);
    runCommand(id);
  };

  return (
    <div className="web-menu" ref={box}>
      <button
        ref={opener}
        className="icon-btn"
        title={tx("웹에서 가져오기")}
        aria-label={tx("웹에서 가져오기")}
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="web" />
        <Icon name="down" className="ui-icon caret" />
      </button>
      {open && (
        <div className="menu" role="menu">
          <button role="menuitem" onClick={() => run("note.webClip")}>
            {tx("웹 페이지 클립…")}
            <small>{tx("주소를 넣으면 본문을 노트로 가져옵니다")}</small>
          </button>
          <button role="menuitem" disabled={!hasNote} onClick={() => run("note.fetchWebImages")}>
            {tx("이 노트의 웹 그림 모두 받기")}
            <small>{hasNote ? tx("웹 주소로 넣은 그림을 첨부 폴더에 저장합니다") : tx("노트를 열면 쓸 수 있습니다")}</small>
          </button>
        </div>
      )}
    </div>
  );
}
