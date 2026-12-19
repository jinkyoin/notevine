// SCR-04, FR-PRP-07: 조건 표 만들기·고치기 대화상자. 폴더·조건·열·정렬·최대 줄 수를 골라
// ```query 블록 원문을 만든다. 원문은 아래에 미리 보이고, 맞는 노트 수도 바로 센다.
import { useEffect, useMemo, useRef, useState } from "react";
import { api, type TreeNode } from "../api";
import { useApp } from "../store";
import { tx } from "../i18n";
import { DEFAULT_LIMIT, listText, MAX_LIMIT, parseList, serializeQueryBlock, writesBack, type Cond, type CondOp, type QuerySpec, type SortKey } from "../lib/queryBlock";
import { useQueryResult } from "./useQueryResult";

const OP_LABEL: [CondOp, string][] = [
  ["eq", tx("같음 (=)")],
  ["ne", tx("같지 않음 (!=)")],
  ["contains", tx("포함 (~)")],
  ["ge", tx("이상·이후 (>=)")],
  ["gt", tx("초과 (>)")],
  ["le", tx("이하·이전 (<=)")],
  ["lt", tx("미만 (<)")],
  ["empty", tx("비어 있음")],
  ["filled", tx("비어 있지 않음")],
];

type Kind = Cond["kind"];
const KIND_LABEL: [Kind, string][] = [
  ["prop", tx("속성")],
  ["tag", tx("태그")],
  ["text", tx("글자")],
];

function folders(nodes: TreeNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.kind !== "folder") continue;
    out.push(n.path);
    folders(n.children ?? [], out);
  }
  return out;
}

const blank = (kind: Kind): Cond => (kind === "prop" ? { kind, key: "", op: "eq", value: "" } : kind === "tag" ? { kind, tag: "" } : { kind, text: "" });

/**
 * Leaves out conditions, columns and sort keys still empty. "비어 있음"/"비어 있지 않음" take no
 * value: one typed before the comparison changed stays in the (hidden) box but not in the result.
 */
function cleaned(spec: QuerySpec): QuerySpec {
  return {
    from: spec.from.map((f) => f.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean),
    where: spec.where.filter((c) =>
      c.kind === "prop" ? c.key.trim() && (c.op === "empty" || c.op === "filled" || c.value.trim()) : c.kind === "tag" ? c.tag.trim().replace(/^#/, "") : c.text.trim(),
    ).map((c) => (c.kind === "tag" ? { kind: "tag", tag: c.tag.trim().replace(/^#/, "") } : c.kind === "prop" ? { ...c, key: c.key.trim(), value: c.op === "empty" || c.op === "filled" ? "" : c.value.trim() } : { kind: "text", text: c.text.trim() })),
    show: spec.show.map((s) => s.trim()).filter(Boolean),
    sort: spec.sort.filter((s) => s.key.trim()).map((s) => ({ key: s.key.trim(), desc: s.desc })),
    limit: spec.limit,
  };
}

export function QueryBuilder({
  initial,
  mode,
  onDone,
  onCancel,
}: {
  initial: QuerySpec;
  mode: "new" | "edit";
  onDone: (spec: QuerySpec) => void;
  onCancel: () => void;
}) {
  const [spec, setSpec] = useState<QuerySpec>(() => ({
    ...initial,
    where: initial.where.length ? initial.where : [blank("prop")],
    show: initial.show.length ? initial.show : ["title", "modified"],
  }));
  const [keys, setKeys] = useState<string[]>([]);
  const [tags, setTags] = useState<string[]>([]);
  const [values, setValues] = useState<Record<string, string[]>>({});
  const [newCol, setNewCol] = useState("");
  // The folder box as typed; read with the block's list rule ("a, b" in quotes is one folder).
  const [fromText, setFromText] = useState(() => listText(initial.from));
  // Keys (Esc, typing) go to the dialog, not the editor or the button that opened it.
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus(), []);
  const tree = useApp((s) => s.tree);
  const folderList = useMemo(() => folders(tree), [tree]);

  useEffect(() => {
    api.propertyKeys().then(setKeys, () => {});
    api.allTags().then((t) => setTags(t.map((x) => x.tag)), () => {});
  }, []);
  // Suggested values of each property named in a condition.
  const propKeys = spec.where.flatMap((c) => (c.kind === "prop" && c.key.trim() ? [c.key.trim()] : []));
  useEffect(() => {
    for (const k of propKeys) {
      if (values[k]) continue;
      api.propertyValues(k).then((v) => setValues((m) => ({ ...m, [k]: v })), () => {});
    }
  }, [propKeys.join("\u0000")]); // eslint-disable-line react-hooks/exhaustive-deps

  // Counted a moment after the last change, not on every key.
  const final = useMemo(() => cleaned(spec), [spec]);
  const [counted, setCounted] = useState<QuerySpec | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setCounted(final), 300);
    return () => clearTimeout(t);
  }, [final]);
  const { result } = useQueryResult(counted);
  const source = serializeQueryBlock(final);
  // What is counted above is what gets saved: a value the block text can't hold stops the save.
  const ok = useMemo(() => writesBack(final), [final]);

  const columns = ["title", "modified", "folder", ...keys];
  const setWhere = (i: number, c: Cond) => setSpec((s) => ({ ...s, where: s.where.map((x, j) => (j === i ? c : x)) }));
  const setSort = (i: number, k: SortKey) => setSpec((s) => ({ ...s, sort: s.sort.map((x, j) => (j === i ? k : x)) }));
  const moveCol = (i: number, d: number) =>
    setSpec((s) => {
      const show = [...s.show];
      const j = i + d;
      if (j < 0 || j >= show.length) return s;
      [show[i], show[j]] = [show[j], show[i]];
      return { ...s, show };
    });
  const addCol = () => {
    const c = newCol.trim();
    if (c && !spec.show.includes(c)) setSpec((s) => ({ ...s, show: [...s.show, c] }));
    setNewCol("");
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={onCancel}
      // Keys belong to the dialog, not the app's shortcuts or the editor under it.
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape" && !e.nativeEvent.isComposing) onCancel();
      }}
    >
      <div
        ref={box}
        tabIndex={-1}
        className="modal query-builder"
        role="dialog"
        aria-modal="true"
        aria-label={tx("조건 표")}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h2>{mode === "new" ? tx("조건 표 넣기") : tx("조건 표 고치기")}</h2>
        <p className="muted small">{tx("조건에 맞는 노트를 폴더와 상관없이 모아 표로 보입니다. 표는 노트가 바뀌면 저절로 바뀝니다.")}</p>
        <datalist id="qb-keys">
          {keys.map((k) => (
            <option key={k} value={k} />
          ))}
        </datalist>
        <datalist id="qb-cols">
          {columns.map((k) => (
            <option key={k} value={k} />
          ))}
        </datalist>
        <datalist id="qb-tags">
          {tags.map((k) => (
            <option key={k} value={k} />
          ))}
        </datalist>
        <datalist id="qb-folders">
          {folderList.map((k) => (
            <option key={k} value={k} />
          ))}
        </datalist>
        <div className="qb-body">
          <section>
            <h3>{tx("폴더")}</h3>
            <input
              className="qb-wide"
              list="qb-folders"
              placeholder={tx("비우면 노트 폴더 전체 (쉼표로 여러 개, 쉼표가 든 이름은 \"따옴표\"로)")}
              aria-label={tx("폴더")}
              value={fromText}
              onChange={(e) => {
                setFromText(e.target.value);
                setSpec((s) => ({ ...s, from: parseList(e.target.value) }));
              }}
            />
          </section>
          <section>
            <h3>{tx("조건 (모두 맞아야 함)")}</h3>
            {spec.where.map((c, i) => (
              <div className="qb-row" key={i}>
                <select aria-label={tx("조건 종류")} value={c.kind} onChange={(e) => setWhere(i, blank(e.target.value as Kind))}>
                  {KIND_LABEL.map(([k, l]) => (
                    <option key={k} value={k}>
                      {l}
                    </option>
                  ))}
                </select>
                {c.kind === "prop" && (
                  <>
                    <input list="qb-keys" aria-label={tx("속성 이름")} placeholder={tx("속성 (예: type)")} value={c.key} onChange={(e) => setWhere(i, { ...c, key: e.target.value })} />
                    <select aria-label={tx("비교")} value={c.op} onChange={(e) => setWhere(i, { ...c, op: e.target.value as CondOp })}>
                      {OP_LABEL.map(([o, l]) => (
                        <option key={o} value={o}>
                          {l}
                        </option>
                      ))}
                    </select>
                    {c.op !== "empty" && c.op !== "filled" && (
                      <>
                        <input
                          list={`qb-v-${i}`}
                          aria-label={tx("값")}
                          placeholder={tx("값 (날짜는 today-7도 됨)")}
                          value={c.value}
                          onChange={(e) => setWhere(i, { ...c, value: e.target.value })}
                        />
                        <datalist id={`qb-v-${i}`}>
                          {(values[c.key.trim()] ?? []).map((v) => (
                            <option key={v} value={v} />
                          ))}
                        </datalist>
                      </>
                    )}
                  </>
                )}
                {c.kind === "tag" && (
                  <input list="qb-tags" aria-label={tx("태그")} placeholder={tx("태그 (# 없이)")} value={c.tag} onChange={(e) => setWhere(i, { ...c, tag: e.target.value })} />
                )}
                {c.kind === "text" && (
                  <input aria-label={tx("글자")} placeholder={tx("제목·본문에 들어 있는 글자")} value={c.text} onChange={(e) => setWhere(i, { ...c, text: e.target.value })} />
                )}
                <button type="button" className="icon-btn" aria-label={tx("조건 빼기")} title={tx("조건 빼기")} onClick={() => setSpec((s) => ({ ...s, where: s.where.filter((_, j) => j !== i) }))}>
                  ×
                </button>
              </div>
            ))}
            <button type="button" className="btn ghost small" onClick={() => setSpec((s) => ({ ...s, where: [...s.where, blank("prop")] }))}>
              {tx("+ 조건 추가")}
            </button>
          </section>
          <section>
            <h3>{tx("열")}</h3>
            <div className="qb-cols">
              {spec.show.map((c, i) => (
                <span className="qb-col" key={c + i}>
                  {c}
                  <button type="button" aria-label={tx("앞으로")} title={tx("앞으로")} onClick={() => moveCol(i, -1)} disabled={i === 0}>
                    ‹
                  </button>
                  <button type="button" aria-label={tx("뒤로")} title={tx("뒤로")} onClick={() => moveCol(i, 1)} disabled={i === spec.show.length - 1}>
                    ›
                  </button>
                  <button type="button" aria-label={tx("열 빼기")} title={tx("열 빼기")} onClick={() => setSpec((s) => ({ ...s, show: s.show.filter((_, j) => j !== i) }))}>
                    ×
                  </button>
                </span>
              ))}
            </div>
            <div className="qb-row">
              <input
                list="qb-cols"
                aria-label={tx("넣을 열")}
                placeholder={tx("title, modified, folder 또는 속성")}
                value={newCol}
                onChange={(e) => setNewCol(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    addCol();
                  }
                }}
              />
              <button type="button" className="btn ghost small" onClick={addCol}>
                {tx("열 추가")}
              </button>
            </div>
          </section>
          <section>
            <h3>{tx("정렬")}</h3>
            {spec.sort.map((k, i) => (
              <div className="qb-row" key={i}>
                <input list="qb-cols" aria-label={tx("정렬할 열")} value={k.key} onChange={(e) => setSort(i, { ...k, key: e.target.value })} />
                <select aria-label={tx("정렬 방향")} value={k.desc ? "desc" : "asc"} onChange={(e) => setSort(i, { ...k, desc: e.target.value === "desc" })}>
                  <option value="asc">{tx("오름차순 (옛것·작은 것 먼저)")}</option>
                  <option value="desc">{tx("내림차순 (최신·큰 것 먼저)")}</option>
                </select>
                <button type="button" className="icon-btn" aria-label={tx("정렬 빼기")} title={tx("정렬 빼기")} onClick={() => setSpec((s) => ({ ...s, sort: s.sort.filter((_, j) => j !== i) }))}>
                  ×
                </button>
              </div>
            ))}
            {!spec.sort.length && <p className="muted small">{tx("정하지 않으면 수정일 최신순입니다.")}</p>}
            <button type="button" className="btn ghost small" onClick={() => setSpec((s) => ({ ...s, sort: [...s.sort, { key: "", desc: true }] }))}>
              {tx("+ 정렬 추가")}
            </button>
          </section>
          <section>
            <h3>{tx("최대 줄 수")}</h3>
            <input
              type="number"
              min={1}
              max={MAX_LIMIT}
              aria-label={tx("최대 줄 수")}
              placeholder={String(DEFAULT_LIMIT)}
              value={spec.limit ?? ""}
              onChange={(e) => {
                const n = Math.floor(Number(e.target.value));
                setSpec((s) => ({ ...s, limit: e.target.value && n > 0 ? Math.min(n, MAX_LIMIT) : null }));
              }}
            />
            <span className="muted small"> {tx("비우면 {0}줄, 많아도 {1}줄까지", DEFAULT_LIMIT, MAX_LIMIT)}</span>
          </section>
          <section>
            <h3>
              {tx("원문")}
              {result && <span className="muted small"> · {tx("맞는 노트 {0}개", result.total)}</span>}
            </h3>
            <pre className="qb-source">{"```query\n" + (source ? source + "\n" : "") + "```"}</pre>
            {!ok && <p className="query-warn">{tx("원문으로 그대로 쓸 수 없는 값(줄바꿈 등)이 있어 넣을 수 없습니다. 그 값을 고쳐 주세요")}</p>}
          </section>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn ghost" onClick={onCancel}>
            {tx("취소")}
          </button>
          <button type="button" className="btn primary" disabled={!ok} onClick={() => ok && onDone(final)}>
            {mode === "new" ? tx("넣기") : tx("고치기")}
          </button>
        </div>
      </div>
    </div>
  );
}
