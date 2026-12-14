// 따로 보관한 글(추가 보관본)을 새 노트로 꺼낸다 (NFR-REL-01). 같은 이름이 있으면 웹 클립 저장처럼
// "이름 2", "이름 3"… 으로 다음 이름을 쓴다. 노트를 만든 뒤에만 보관본을 지운다.
import type { Draft } from "./drafts";
import { dropExtraDraft } from "./drafts";

/** How many numbered names are tried before giving up (as for web clips). */
const MAX_TRIES = 50;

/**
 * Makes a note of the kept text under `base` (or "base 2", "base 3"… when taken) and forgets the
 * kept copy. `create` makes the note and returns its path; it throws `{ code: "already_exists" }`
 * for a taken name. Any other failure, or every name taken, throws and the kept text stays.
 */
export async function takeOutKept(
  extra: { key: string; draft: Draft },
  base: string,
  create: (name: string, text: string) => Promise<string>,
): Promise<string> {
  let last: unknown = null;
  for (let n = 1; n <= MAX_TRIES; n++) {
    try {
      const made = await create(n === 1 ? base : `${base} ${n}`, extra.draft.text);
      dropExtraDraft(extra.key);
      return made;
    } catch (e) {
      if ((e as { code?: string })?.code !== "already_exists") throw e;
      last = e;
    }
  }
  throw last;
}
