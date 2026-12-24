// SCR-04 강조 상자 종류 더하기·고치기 (FR-EDT-09): 이름·아이콘·색을 정해 이 노트 폴더의 설정에 저장한다.
// 노트의 글은 고치지 않는다.
import { useState } from "react";
import { createPortal } from "react-dom";
import type { CustomCallout } from "../api";
import { FOLDER_COLORS } from "../editor/colors";
import { calloutNameProblem, firstChar } from "../lib/callout";
import { useApp } from "../store";

import { tx } from "../i18n";

/** `edit`: the type being changed; without it a new one is added. */
export function CalloutTypeDialog({ edit, onClose }: { edit?: CustomCallout; onClose: () => void }) {
  const [name, setName] = useState(edit?.name ?? "");
  const [icon, setIcon] = useState(edit?.icon ?? "");
  const [color, setColor] = useState(edit?.color ?? FOLDER_COLORS[0].value);
  const [saving, setSaving] = useState(false);
  const problem = calloutNameProblem(name, edit?.name);
  const why =
    problem === "taken"
      ? tx("이미 있는 이름입니다")
      : problem === "chars"
        ? tx("이름에 쓸 수 없는 글자가 있습니다: {0}", "[ ] \\ ` < > | # * ~ = $")
        : problem === "long"
          ? tx("이름은 20자까지 쓸 수 있습니다")
          : "";

  /** Saves the list as `change` makes it from the latest one; false when it could not be saved. */
  const store = async (change: (list: CustomCallout[]) => CustomCallout[]) => {
    const { config, saveConfig } = useApp.getState();
    const next = change(config.callout_types ?? []);
    await saveConfig({ ...config, callout_types: next });
    return useApp.getState().config.callout_types === next;
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (problem || saving) return;
    const made = { name: name.trim(), icon: firstChar(icon), color };
    setSaving(true);
    const ok = await store((list) => (edit && list.includes(edit) ? list.map((c) => (c === edit ? made : c)) : [...list, made]));
    setSaving(false);
    if (ok) onClose();
  };

  const remove = async () => {
    onClose();
    const sure = await useApp.getState().ask(
      tx("강조 상자 종류 지우기"),
      tx("\"{0}\" 종류를 메뉴에서 지웁니다. 노트의 글은 그대로이고, 이 종류로 쓴 상자는 '참고' 모양으로 보입니다.", edit!.name),
      tx("지우기"),
    );
    if (sure) await store((list) => list.filter((c) => c !== edit));
  };

  // In the body: the format bar's own layer would put it under the panels.
  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.nativeEvent.isComposing) onClose();
      }}
    >
      <div className="modal" role="dialog" aria-modal="true" aria-label={tx("강조 상자 종류")} onMouseDown={(e) => e.stopPropagation()}>
        <h2>{edit ? tx("강조 상자 종류 고치기") : tx("강조 상자 종류 추가")}</h2>
        <form className="callout-form" onSubmit={(e) => void save(e)}>
          <label>
            {tx("이름")}
            <input name="name" autoFocus value={name} placeholder={tx("예: 일정")} onChange={(e) => setName(e.target.value)} />
          </label>
          {why && <p className="small error-text">{why}</p>}
          <label>
            {tx("아이콘 (한 글자, 비우면 이름의 첫 글자)")}
            <input name="icon" value={icon} placeholder={firstChar(name)} onChange={(e) => setIcon(e.target.value)} />
          </label>
          <span className="small">{tx("색")}</span>
          <div className="menu-swatches">
            {FOLDER_COLORS.map((c) => (
              <button
                key={c.value}
                type="button"
                className={`menu-swatch${color === c.value ? " on" : ""}`}
                title={c.name}
                aria-label={c.name}
                aria-pressed={color === c.value}
                style={{ background: c.value }}
                onClick={() => setColor(c.value)}
              />
            ))}
          </div>
          <div className="note-view callout-sample">
            <div className={`callout callout-c-${color.slice(1)}`}>
              <div className="callout-title">
                <span className="callout-icon">{firstChar(icon) || firstChar(name)}</span>
                {name.trim() || tx("이름")}
              </div>
            </div>
          </div>
          {edit && name.trim() !== edit.name && (
            <p className="small muted">{tx("이미 쓴 노트의 [!{0}]는 바뀌지 않고 '참고' 모양으로 보입니다.", edit.name)}</p>
          )}
          <div className="modal-actions">
            {edit && (
              <button type="button" className="btn ghost danger-left" onClick={() => void remove()}>
                {tx("지우기")}
              </button>
            )}
            <button type="button" className="btn ghost" onClick={onClose}>
              {tx("취소")}
            </button>
            <button type="submit" className="btn primary" disabled={!!problem || saving}>
              {edit ? tx("저장") : tx("추가")}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
