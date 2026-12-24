// SCR-17 알림: 오른쪽 아래. 정보는 4초, 오류와 단추가 있는 알림은 10초 뒤
// 사라지고 × 로 먼저 닫을 수 있다. 마우스나 키보드 초점이 올라가 있는 동안에는 사라지지 않는다.
import { useApp } from "../store";

import { tx } from "../i18n";
export function Toasts() {
  const toasts = useApp((s) => s.toasts);
  const dismiss = useApp((s) => s.dismissToast);
  const hold = useApp((s) => s.holdToasts);
  return (
    <div
      className="toasts"
      role="status"
      onMouseOver={() => hold(true)}
      onMouseLeave={() => hold(false)}
      onFocus={() => hold(true)}
      onBlur={() => hold(false)}
    >
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          <span>{t.message}</span>
          {t.action && (
            <button
              className="toast-action"
              onClick={() => {
                dismiss(t.id);
                t.action!.run();
              }}
            >
              {t.action.label}
            </button>
          )}
          <button className="icon-btn" title={tx("닫기")} onClick={() => dismiss(t.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
