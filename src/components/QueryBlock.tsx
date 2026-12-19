// SCR-04, FR-PRP-07: 노트 안 조건 표. ```query 블록의 조건에 맞는 노트를 색인에서 읽어 읽기 전용 표로 보인다.
// 편집 모드(editor/queryBlock.ts)와 읽기 모드(NoteView) 모두 이 화면을 쓴다. 노트가 저장되거나
// 다른 프로그램이 바꾸거나 색인이 다시 만들어지면 다시 읽는다.
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { useApp } from "../store";
import { tx } from "../i18n";
import { builtIn, cellText, condText, parseQueryBlock, serializeQueryBlock, shownColumns, type QuerySpec } from "../lib/queryBlock";
import { rowsFollowable, useQueryResult } from "./useQueryResult";
import { QueryBuilder } from "./QueryBuilder";
import "./QueryBlock.css";

export function columnLabel(col: string): string {
  const b = builtIn(col);
  return b === "title" ? tx("제목") : b === "modified" ? tx("수정일") : b === "folder" ? tx("폴더") : col;
}

/** One line telling what the table holds. */
export function specSummary(spec: QuerySpec): string {
  const parts = [...spec.from.map((f) => `${f}/`), ...spec.where.map(condText)];
  return parts.join(" · ") || tx("모든 노트");
}

/** A builder open on one block. */
export interface QueryEditSession {
  /** Writes `body` into the block. False, writing nothing, when the block changed or went away meanwhile. */
  commit(body: string): boolean;
  /** The builder closed without writing. */
  cancel(): void;
}

export interface QueryBlockProps {
  /** The block body, between the fences. */
  source: string;
  /**
   * Starts changing the block with the builder (null when it can't be found). The session writes
   * only into the block it was opened on, and only if that block wasn't changed, replaced or
   * taken out meanwhile. Without it (read mode) the table can't be changed.
   */
  beginEdit?: () => QueryEditSession | null;
  /** Shows the block's text for editing by hand. */
  onRaw?: () => void;
  /** Opens the builder at once (a block just put in). */
  startEditing?: boolean;
  /** In the editor, which stays (hidden) under the read view: no reading while that is shown. */
  inEditor?: boolean;
}

export function QueryBlockView({ source, beginEdit, onRaw, startEditing, inEditor }: QueryBlockProps) {
  const parsed = useMemo(() => parseQueryBlock(source), [source]);
  const { spec } = parsed;
  const hidden = useApp((s) => !!inEditor && s.readMode);
  const { result, error, pending, warnings, root: resultRoot } = useQueryResult(spec, !hidden);
  // The builder's session on this block, while it is open.
  const [editing, setEditing] = useState<QueryEditSession | null>(() => (startEditing && beginEdit?.()) || null);
  const edit = () => {
    const s = beginEdit?.();
    if (s) setEditing(s);
  };
  // The table going away (its note closed) closes the builder without writing.
  useEffect(() => () => editing?.cancel(), [editing]);
  const cols = shownColumns(spec);
  const unknown = [...parsed.warnings, ...warnings];

  // Rows on screen while a new read is under way may be from before a change: not followed then.
  // Checked again when clicked: the folder may be switching (or switched) since this was drawn, and
  // a row's path read in one folder must not open the same path in another.
  const rowsRoot = result ? resultRoot : null;
  const open = (path: string) =>
    !pending && rowsFollowable(rowsRoot) && useApp.getState().openNote(path, undefined, undefined, { newTab: true });

  return (
    <div className={pending ? "query-block query-pending" : "query-block"} aria-busy={pending}>
      <div className="query-bar">
        <span className="query-summary" title={source}>
          {specSummary(spec)}
        </span>
        {result && pending && <span className="query-count">{tx("읽는 중…")}</span>}
        {result && !pending && (
          <span className="query-count">
            {result.total > result.rows.length ? tx("{0}개 중 {1}개", result.total, result.rows.length) : tx("{0}개", result.total)}
          </span>
        )}
        <span className="query-spacer" />
        {beginEdit && (
          <button type="button" className="query-btn" onClick={edit}>
            {tx("조건 고치기")}
          </button>
        )}
        {onRaw && (
          <button type="button" className="query-btn" onClick={onRaw}>
            {tx("원문 편집")}
          </button>
        )}
      </div>
      {unknown.length > 0 && <p className="query-warn">{tx("읽지 못해 뺀 것: {0}", unknown.join(" / "))}</p>}
      {error ? (
        <p className="query-warn">{tx("조건 표를 읽지 못했습니다: {0}", error)}</p>
      ) : !result ? (
        <p className="query-empty">{tx("읽는 중…")}</p>
      ) : !result.rows.length ? (
        <p className="query-empty">{tx("조건에 맞는 노트가 없습니다.")}</p>
      ) : (
        <div className="query-scroll">
          <table className="query-table">
            <thead>
              <tr>
                {cols.map((c, i) => (
                  <th key={i}>{columnLabel(c)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row) => (
                <tr key={row.path}>
                  {cols.map((c, i) =>
                    builtIn(c) === "title" ? (
                      <td key={i} className="query-title">
                        <a
                          href="#"
                          title={row.path}
                          onClick={(e) => {
                            e.preventDefault();
                            open(row.path);
                          }}
                          onAuxClick={(e) => {
                            if (e.button !== 1) return;
                            e.preventDefault();
                            open(row.path);
                          }}
                        >
                          {row.title}
                        </a>
                      </td>
                    ) : (
                      <td key={i}>{cellText(row, c)}</td>
                    ),
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing &&
        createPortal(
          <QueryBuilder
            initial={spec}
            mode={startEditing ? "new" : "edit"}
            onCancel={() => setEditing(null)}
            onDone={(next) => {
              setEditing(null);
              if (!editing.commit(serializeQueryBlock(next) || "show: title, modified")) {
                useApp.getState().toast(tx("그사이 조건 표가 바뀌거나 지워져 고치지 않았습니다. 조건 고치기를 다시 열어 주세요"), "error");
              }
            }}
          />,
          document.body,
        )}
    </div>
  );
}

/** A table mounted into a plain element (CodeMirror widget, read view). */
export interface MountedQuery {
  update(props: QueryBlockProps): void;
  unmount(): void;
}

export function mountQueryBlock(el: HTMLElement, props: QueryBlockProps): MountedQuery {
  const root: Root = createRoot(el);
  root.render(<QueryBlockView {...props} />);
  return {
    update: (p) => root.render(<QueryBlockView {...p} />),
    // Not during React's own rendering (an editor going away with its note).
    unmount: () => queueMicrotask(() => root.unmount()),
  };
}

/**
 * Read view: every ```query block outside embedded notes becomes its table. Returns the cleanup.
 * The source is the <code> text (sanitized HTML keeps it as text).
 */
export function mountQueryBlocks(root: HTMLElement): () => void {
  const mounted: MountedQuery[] = [];
  root.querySelectorAll<HTMLElement>("pre > code.language-query").forEach((code) => {
    const pre = code.parentElement!;
    if (pre.closest(".note-embed-body")) return;
    const host = document.createElement("div");
    host.className = "query-host";
    const source = (code.textContent ?? "").replace(/\n$/, "");
    pre.replaceWith(host);
    mounted.push(mountQueryBlock(host, { source }));
  });
  return () => mounted.forEach((m) => m.unmount());
}
