// 오른쪽 패널의 칸: 제목 줄을 누르면 접고 편다. 접어도 내용은 감추기만 해서 적던 값이 남는다.
import type { ReactNode } from "react";
import { useRightPanel } from "../lib/rightPanel";

/** The title of a section, as the button that folds it. `id` as in `useRightPanel().folded`. */
export function FoldTitle({ id, title, count, hint }: { id: string; title: string; count?: number; hint?: string }) {
  const folded = useRightPanel((s) => s.folded.includes(id));
  return (
    <h3 className="panel-heading fold-title" title={hint}>
      <button aria-expanded={!folded} onClick={() => useRightPanel.getState().setFolded(id, !folded)}>
        <span className="mentions-caret" aria-hidden="true">
          {folded ? "▸" : "▾"}
        </span>
        <span className="fold-name">{title}</span>
        {count !== undefined && <span className="count">{count}</span>}
      </button>
    </h3>
  );
}

export function PanelFold({ id, title, count, hint, className, plugin, children }: { id: string; title: string; count?: number; hint?: string; className?: string; plugin?: string; children: ReactNode }) {
  const folded = useRightPanel((s) => s.folded.includes(id));
  return (
    <section className={`panel-section fold${className ? ` ${className}` : ""}`} data-plugin={plugin} aria-label={title}>
      <FoldTitle id={id} title={title} count={count} hint={hint} />
      <div className="fold-body" hidden={folded}>
        {children}
      </div>
    </section>
  );
}
