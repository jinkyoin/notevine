// FR-PRP-07 × FR-EXP-01·02: PDF 내보내기·인쇄 상자의 조건 표. ```query 블록을 원문 대신 그 시점의 결과 표로 그린다.
// 질의는 블록마다 한 번, 작업을 시작한 노트 폴더에서 한다(그동안 폴더는 lib/vaultHold로 잡혀 있고, 답이 온 뒤에도
// `live`로 다시 확인한다). 결과를 얻지 못하면(오류, 시간 초과, 폴더 바뀜) 원문 대신 짧은 안내가 남는다.
// 행 수는 화면과 같다(기본 100, 많아도 500). 표는 화면의 스크롤 상자 없이 그려 종이에서 다음 쪽으로 이어진다.
import { api, errorMessage, type TableResult } from "../api";
import { useApp } from "../store";
import { tx } from "../i18n";
import { builtIn, cellText, parseQueryBlock, shownColumns, toRequest, type QuerySpec } from "../lib/queryBlock";
import { columnLabel, specSummary } from "./QueryBlock";

/** The longest one table's read may take before its notice is printed instead. */
export const QUERY_PRINT_MS = 10_000;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
};

/** What is printed while the table is read, and stays when it can't be. */
function notice(block: HTMLElement, spec: QuerySpec, why?: string) {
  const bar = el("div", "query-bar");
  bar.append(el("span", "query-summary", specSummary(spec)));
  const p = el("p", "query-warn", why ? tx("조건 표를 불러오지 못했습니다: {0}", why) : tx("조건 표를 불러오지 못했습니다"));
  block.replaceChildren(bar, p);
}

/** The table as text (no links: paper can't follow them). */
function fill(block: HTMLElement, spec: QuerySpec, warnings: string[], result: TableResult) {
  const bar = el("div", "query-bar");
  bar.append(el("span", "query-summary", specSummary(spec)));
  bar.append(
    el(
      "span",
      "query-count",
      result.total > result.rows.length ? tx("{0}개 중 {1}개", result.total, result.rows.length) : tx("{0}개", result.total),
    ),
  );
  const parts: HTMLElement[] = [bar];
  if (warnings.length) parts.push(el("p", "query-warn", tx("읽지 못해 뺀 것: {0}", warnings.join(" / "))));
  if (!result.rows.length) {
    parts.push(el("p", "query-empty", tx("조건에 맞는 노트가 없습니다.")));
  } else {
    const cols = shownColumns(spec);
    const table = el("table", "query-table");
    const head = el("tr");
    for (const c of cols) head.append(el("th", "", columnLabel(c)));
    table.append(el("thead"), el("tbody"));
    table.tHead!.append(head);
    for (const row of result.rows) {
      const tr = el("tr");
      for (const c of cols) tr.append(builtIn(c) === "title" ? el("td", "query-title", row.title) : el("td", "", cellText(row, c)));
      table.tBodies[0].append(tr);
    }
    parts.push(table);
  }
  block.replaceChildren(...parts);
}

/**
 * Turns every ```query block of `root` (not those of embedded notes, as in the read view) into its table, read
 * now. Nothing is put in once `live()` is false; each table waits `ms` at most. Never rejects.
 */
export async function drawQueryTables(root: HTMLElement, live: () => boolean, ms = QUERY_PRINT_MS): Promise<void> {
  const jobs: Promise<void>[] = [];
  root.querySelectorAll<HTMLElement>("pre > code.language-query").forEach((code) => {
    const pre = code.parentElement!;
    if (pre.closest(".note-embed-body")) return;
    const { spec, warnings: parsedWarnings } = parseQueryBlock((code.textContent ?? "").replace(/\n$/, ""));
    const block = el("div", "query-block query-print");
    // The notice first: what stays if the answer never comes in time.
    notice(block, spec);
    pre.replaceWith(block);
    const { query, warnings } = toRequest(spec, { today: new Date(), templateFolder: useApp.getState().config?.template_folder });
    jobs.push(
      (async () => {
        if (!live()) return;
        let timer = 0;
        const late = new Promise<never>((_, reject) => {
          timer = window.setTimeout(() => reject(new Error(tx("너무 오래 걸립니다"))), ms);
        });
        try {
          const result = await Promise.race([api.queryTable(query), late]);
          if (live()) fill(block, spec, [...parsedWarnings, ...warnings], result);
        } catch (e) {
          if (live()) notice(block, spec, errorMessage(e));
        } finally {
          window.clearTimeout(timer);
        }
      })(),
    );
  });
  await Promise.all(jobs);
}
