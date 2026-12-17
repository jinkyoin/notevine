// 보관하지 못한 편집 글 알림 (P6, NFR-REL-01). 오류 화면이나 재로드 충돌에서 노트·충돌 사본·앱 데이터 어디에도
// 넣지 못해 메모리에만 남은 글(lib/emergency)을 앱 수준에서 보여 준다. 노트 폴더를 바꿔 그 글을 낸 화면이
// 사라져도 여기서 복사·다시 보관·버리기(확인 후)를 할 수 있다. 앱 종료는 따로 묻는다(lib/quit).
// 화면 디자인은 나중에 다듬는다.
import { useEffect, useReducer } from "react";
import { forgetUnkept, keepAgain, onUnkeptChange, unkeptList, type Unkept } from "../lib/emergency";
import { useApp } from "../store";
import { tx } from "../i18n";

/** Puts the texts on the clipboard (with their note paths when more than one). */
export function copyUnkept(list: Unkept[]): void {
  const text = list.map((u) => (list.length > 1 ? `# ${u.path}\n\n${u.text}` : u.text)).join("\n\n");
  const toast = useApp.getState().toast;
  void Promise.resolve()
    .then(() => navigator.clipboard.writeText(text))
    .then(
      () => toast(tx("내용을 클립보드에 복사했습니다"), "info"),
      (e) => toast(tx("복사하지 못했습니다: {0}", String(e)), "error"),
    );
}

/** Tries app data again for each; returns how many it took. Tells when some are still refused. */
export function keepUnkeptAgain(list: Unkept[]): number {
  const kept = list.filter((u) => keepAgain(u)).length;
  if (kept < list.length) useApp.getState().toast(tx("이번에도 보관하지 못했습니다. [내용 복사]로 옮겨 두세요."), "error");
  return kept;
}

/** Re-renders the caller whenever texts are added to or leave the list. */
export function useUnkept(): Unkept[] {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onUnkeptChange(redraw), []);
  return unkeptList();
}

export function UnkeptNotice() {
  const list = useUnkept();
  if (!list.length) return null;

  const discard = async (u: Unkept) => {
    const go = await useApp
      .getState()
      .ask(
        tx("보관하지 못한 글"),
        tx("\"{0}\"에서 편집하던 글을 버릴까요? 이 글은 어디에도 저장되지 않아 되돌릴 수 없습니다.", u.path),
        tx("버리기"),
        { focusCancel: true },
      );
    if (go) forgetUnkept(u);
  };

  return (
    <div className="unkept-notice" role="alert">
      <p>{tx("보관하지 못한 편집 글이 {0}개 있습니다. 앱을 끄기 전에 [내용 복사]로 옮기거나 [다시 보관]을 누르세요.", list.length)}</p>
      <ul>
        {list.map((u, i) => (
          <li key={i} title={u.root}>
            <span>{u.path}</span>{" "}
            <button className="btn small" onClick={() => copyUnkept([u])}>
              {tx("내용 복사")}
            </button>{" "}
            <button className="btn small" onClick={() => keepUnkeptAgain([u])}>
              {tx("다시 보관")}
            </button>{" "}
            <button className="btn small" onClick={() => void discard(u)}>
              {tx("버리기")}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
