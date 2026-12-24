// 강조 상자: "> [!중요] 제목" 으로 시작하는 인용문을 내용의 중요도나 성격을 보여 주는 색 상자로 그린다.
// 사용자가 노트 폴더마다 종류를 더할 수 있다(FR-EDT-09, 설정의 callout_types).
// 옵시디언·GitHub의 [!important] 같은 영어 이름도 같은 상자로 보인다.

import type { CustomCallout } from "../api";

/** Names the CSS class with the box's color; a type the user added has its color's: `c-2f9e44`. */
export type CalloutKind = "important" | "warning" | "note" | "tip" | "decision" | "question" | "idea" | `c-${string}`;

export interface CalloutType {
  kind: CalloutKind;
  /** The name written in the note: `[!중요]`. */
  label: string;
  icon: string;
}

/** As the format bar lists them: by importance, then by what the content is. */
export const CALLOUTS: CalloutType[] = [
  { kind: "important", label: "중요", icon: "!" },
  { kind: "warning", label: "주의", icon: "⚠" },
  { kind: "note", label: "참고", icon: "i" },
  { kind: "tip", label: "팁", icon: "✓" },
  { kind: "decision", label: "결정", icon: "★" },
  { kind: "question", label: "질문", icon: "?" },
  { kind: "idea", label: "아이디어", icon: "✦" },
];

const ALIASES = new Map<string, CalloutKind>(Object.entries({
  중요: "important",
  important: "important",
  주의: "warning",
  경고: "warning",
  warning: "warning",
  caution: "warning",
  danger: "warning",
  attention: "warning",
  error: "warning",
  참고: "note",
  note: "note",
  info: "note",
  abstract: "note",
  summary: "note",
  quote: "note",
  팁: "tip",
  tip: "tip",
  hint: "tip",
  success: "tip",
  check: "tip",
  done: "tip",
  결정: "decision",
  decision: "decision",
  질문: "question",
  question: "question",
  faq: "question",
  help: "question",
  아이디어: "idea",
  idea: "idea",
} as const));

/** The first line of a quote, after "> ": `[!중요] 제목` (`[!note]-` folds in Obsidian; here it just shows). */
export const CALLOUT_HEAD = /^(\[!([^\]\s](?:[^\]\n]*[^\]\s])?)\][+-]?)(?:[ \t]+(.*))?$/;

const nameKey = (name: string) => name.normalize("NFC").toLowerCase();

let custom: CalloutType[] = [];

/** The first character as it is seen: an emoji made of several code points stays whole. */
export const firstChar = (s: string) => [...new Intl.Segmenter("ko", { granularity: "grapheme" }).segment(s.trim())][0]?.segment ?? "";

/** Takes over the types added in the open note folder. The file may be written by hand, so unusable ones are left out. */
export function setCustomCallouts(list: CustomCallout[] | undefined) {
  custom = [];
  for (const c of Array.isArray(list) ? list : []) {
    if (typeof c?.name !== "string" || calloutNameProblem(c.name)) continue;
    const color = /^#[0-9a-f]{6}$/i.test(c.color) ? c.color.slice(1).toLowerCase() : "1c7ed6";
    const label = c.name.trim();
    custom.push({ kind: `c-${color}`, label, icon: firstChar(String(c.icon ?? "")) || firstChar(label) });
  }
}

/** The types the user added, as the format bar lists them after the app's own. */
export const customCallouts = (): readonly CalloutType[] => custom;

/** Why a type can't have this name: null when it can. `except`: the name of the type being changed. */
export function calloutNameProblem(name: string, except?: string): "empty" | "chars" | "long" | "taken" | null {
  const n = name.trim();
  if (!n) return "empty";
  // These would end the marker, or be read as other markdown.
  if (/[[\]\\`<>|#*~=$\p{Cc}]/u.test(n)) return "chars";
  if (n.length > 20) return "long";
  const key = nameKey(n);
  if (ALIASES.has(key)) return "taken";
  return custom.some((c) => nameKey(c.label) === key && (except === undefined || nameKey(c.label) !== nameKey(except))) ? "taken" : null;
}

export interface CalloutHead {
  type: CalloutType;
  /** Title after the marker, or "" (the label is then shown). */
  title: string;
  /** Length of the `[!…]` marker (with a +/-). */
  markLen: number;
}

/** Reads the callout marker at the start of a quote's first line; null if it isn't one. */
export function calloutHead(firstLine: string): CalloutHead | null {
  const m = CALLOUT_HEAD.exec(firstLine.trimEnd());
  if (!m) return null;
  const key = nameKey(m[2]);
  const kind = ALIASES.get(key);
  const type = (kind ? null : custom.find((c) => nameKey(c.label) === key)) ?? CALLOUTS.find((c) => c.kind === (kind ?? "note"))!;
  return { type, title: (m[3] ?? "").trim(), markLen: m[1].length };
}

/** The marker written for a type: `[!중요]`. */
export const calloutMark = (t: CalloutType) => `[!${t.label}]`;
