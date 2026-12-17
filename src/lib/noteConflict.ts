// SCR-04 편집기의 충돌 사본 (NFR-REL-02). 외부 변경을 다시 읽는 사이에 사용자가 입력했으면
// 디스크의 글은 그대로 두고, 내 글은 백엔드 저장 충돌과 같은 이름 "노트 (충돌 2026-12-14 1830)"로
// 노트 옆에 따로 저장한다.

const pad = (n: number) => String(n).padStart(2, "0");

/** The folder and name (without ".md") of the copy beside `path`, as the backend names its conflict copies. */
export function conflictName(path: string, at: Date): { dir: string; name: string } {
  const slash = path.lastIndexOf("/");
  const dir = slash < 0 ? "" : path.slice(0, slash);
  const stem = path.slice(slash + 1).replace(/\.md$/i, "");
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}${pad(at.getMinutes())}`;
  return { dir, name: `${stem} (충돌 ${stamp})` };
}

/** How many numbered names are tried before giving up (as for kept boards). */
const MAX_TRIES = 50;

/**
 * Writes `text` as a new note beside `path`. `create` makes a note in one write and throws
 * `{ code: "already_exists" }` for a taken name; the next number is tried then. Returns its path.
 */
export async function saveConflictCopy(
  path: string,
  text: string,
  create: (dir: string, name: string, text: string) => Promise<string>,
  at = new Date(),
): Promise<string> {
  const { dir, name } = conflictName(path, at);
  for (let n = 1; ; n++) {
    const made = await create(dir, n > 1 ? `${name} ${n}` : name, text).catch((e: { code?: string }) => {
      if (e?.code !== "already_exists" || n >= MAX_TRIES) throw e;
      return null; // a note of that name is there: try the next number
    });
    if (made) return made;
  }
}
