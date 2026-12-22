// 노트 폴더 막대 (FR-VLT-07): 화면과 상관없는 규칙만 둔다.

/** Same folder path, ignoring case and slash direction (as the backend compares them). */
export function samePath(a: string, b: string): boolean {
  return norm(a) === norm(b);
}

export const norm = (p: string) => p.replace(/\//g, "\\").toLowerCase();

/** One letter as seen: a flag, or a character with its marks and any emoji joined to it. */
const LETTER = /\p{RI}\p{RI}|\P{M}(?:[\p{M}\p{EMod}]|\u200D\p{ExtPict})*/gu;

/** The button's text: the name's first two letters without spaces, a Latin first letter upper-cased. */
export function railLabel(name: string): string {
  const [first, second = ""] = name.normalize("NFC").replace(/\s/g, "").match(LETTER) ?? [];
  return first ? first.toUpperCase() + second : "?";
}

/** Folders to try after closing `closing`: the ones below it first, then the ones above, nearest first. */
export function nextAfterClose(paths: string[], closing: string): string[] {
  const i = paths.findIndex((p) => samePath(p, closing));
  if (i < 0) return paths;
  return [...paths.slice(i + 1), ...paths.slice(0, i).reverse()];
}
