// SCR-05 검색·필터의 [PDF] (FR-SRC-08): PDF 본문에서 찾은 쪽과 문장. 누르면 PDF 보기(SCR-21)의 그 쪽이 열리고,
// [복사]는 문장과 출처(파일·쪽 링크)를 마크다운으로 복사한다.
import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage, type PdfHit, type PdfSearchResult } from "../api";
import { useApp } from "../store";
import { tx } from "../i18n";
import { agreeToRead, hitMarkdown, pdfTerms, retryFailed, updatePdfTexts, usePdfSearch } from "../lib/pdfSearch";
import "./PdfResults.css";

const DEBOUNCE_MS = 200;
/** While PDFs are being read the results are looked up again this often, not after every file. */
const REFRESH_MS = 1500;

export function PdfResults({ text }: { text: string }) {
  const root = useApp((s) => s.vault?.root ?? null);
  const tree = useApp((s) => s.tree);
  const focusSeq = useApp((s) => s.searchFocusSeq);
  const { total, reading, askFirst, empty, onlineOnly, failed, error: readError, seq } = usePdfSearch();
  const [result, setResult] = useState<PdfSearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = useRef<number | undefined>(undefined);

  // New, changed and deleted PDFs change the tree.
  useEffect(() => void updatePdfTexts(), [root, tree, focusSeq]);

  const busy = !!reading;
  useEffect(() => {
    if (busy && refresh.current !== undefined) return;
    window.clearTimeout(refresh.current);
    refresh.current = window.setTimeout(
      () => {
        refresh.current = undefined;
        setTick((t) => t + 1);
      },
      busy ? REFRESH_MS : 0,
    );
  }, [seq, busy]);
  useEffect(
    () => () => {
      window.clearTimeout(refresh.current);
      refresh.current = undefined;
    },
    [],
  );

  useEffect(() => setResult(null), [root]);
  const key = pdfTerms(text).join("\n");
  useEffect(() => {
    if (!root || !key) {
      setResult(null);
      setError(null);
      return;
    }
    let stale = false;
    const t = window.setTimeout(() => {
      api
        .pdfSearch(root, key.split("\n"))
        .then((r) => {
          if (stale) return;
          setResult(r);
          setError(null);
        })
        .catch((e) => !stale && setError(errorMessage(e)));
    }, DEBOUNCE_MS);
    return () => {
      stale = true;
      window.clearTimeout(t);
    };
  }, [root, key, tick]);

  const files = useMemo(() => {
    const out: { path: string; hits: PdfHit[] }[] = [];
    for (const h of result?.hits ?? []) {
      if (out[out.length - 1]?.path !== h.path) out.push({ path: h.path, hits: [] });
      out[out.length - 1].hits.push(h);
    }
    return out;
  }, [result]);

  const copy = (hit: PdfHit) => {
    const { toast } = useApp.getState();
    navigator.clipboard
      .writeText(hitMarkdown(hit))
      .then(() => toast(tx("문장과 출처를 복사했습니다")))
      .catch((e) => toast(tx("복사하지 못했습니다: {0}", errorMessage(e)), "error"));
  };

  return (
    <>
      {reading && (
        <p className="muted small pad pdf-reading" role="status">
          {tx("PDF 글자를 읽는 중 {0}/{1} · 읽은 것부터 찾습니다", reading.done, reading.todo)}
        </p>
      )}
      {askFirst !== null && (
        <div className="pad small">
          <p className="muted">{tx("Google Drive 폴더입니다. 새로 읽을 PDF {0}개 중 이 PC에 없는 것은 읽을 때 내려받습니다.", askFirst)}</p>
          <button className="btn small" onClick={agreeToRead}>
            {tx("PDF 읽기 시작")}
          </button>
        </div>
      )}
      {(error ?? readError) && <p className="error pad small">{error ?? readError}</p>}
      {result && (
        <p className="muted small pad result-summary">
          {result.shown < result.total
            ? tx("{0}쪽에서 찾음 · 앞의 {1}쪽만 표시 · {2}ms", result.total, result.shown, result.took_ms)
            : tx("{0}쪽에서 찾음 · {1}ms", result.total, result.took_ms)}
        </p>
      )}
      <div className="results pdf-results">
        {files.map((f) => (
          <section key={f.path}>
            <div className="pdf-hit-file" title={f.path}>
              <div className="r-title">{f.path.split("/").pop()}</div>
              <div className="r-meta">{f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : tx("맨 위 폴더")}</div>
            </div>
            {f.hits.map((h, i) => (
              <div key={i} className="pdf-hit">
                <button className="pdf-hit-open" onClick={() => useApp.getState().openPdf(h.path, h.page)} title={tx("{0}쪽 열기", h.page)}>
                  <span className="pdf-hit-page">p.{h.page}</span>
                  <span className="pdf-hit-text">{h.parts.map((p, j) => (p.hit ? <mark key={j}>{p.text}</mark> : <span key={j}>{p.text}</span>))}</span>
                </button>
                <button className="btn ghost small pdf-hit-copy" onClick={() => copy(h)} title={tx("문장과 출처를 마크다운으로 복사")}>
                  {tx("복사")}
                </button>
              </div>
            ))}
          </section>
        ))}
        {result?.total === 0 && !reading && <p className="muted small pad">{tx("PDF 본문에 없습니다")}</p>}
        {!key && total !== null && (
          <p className="muted small pad">
            {total ? tx("이 노트 폴더의 PDF {0}개에서 찾습니다. 찾을 말을 넣어 주세요.", total) : tx("이 노트 폴더에 PDF가 없습니다")}
          </p>
        )}
        <Skipped title={tx("글자가 없어 찾지 못하는 PDF {0}개 (스캔본 등)", empty.length)} items={empty.map((path) => ({ path }))} />
        <Skipped title={tx("이 PC에 내려받지 않은 PDF {0}개", onlineOnly.length)} items={onlineOnly.map((path) => ({ path }))} />
        <Skipped title={tx("읽지 못한 PDF {0}개", failed.length)} items={failed}>
          <button className="btn ghost small" disabled={busy} onClick={retryFailed}>
            {tx("다시 시도")}
          </button>
        </Skipped>
      </div>
    </>
  );
}

/** PDFs the search can't look in, folded: nothing found may only mean it is one of these. */
function Skipped({ title, items, children }: { title: string; items: { path: string; error?: string }[]; children?: React.ReactNode }) {
  if (!items.length) return null;
  return (
    <details className="pdf-skipped small">
      <summary>{title}</summary>
      <ul>
        {items.map((f) => (
          <li key={f.path}>
            <button onClick={() => useApp.getState().openPdf(f.path)} title={f.path}>
              {f.path}
            </button>
            {f.error && <div className="muted">{f.error}</div>}
          </li>
        ))}
      </ul>
      {children}
    </details>
  );
}
