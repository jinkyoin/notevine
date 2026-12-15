// @vitest-environment jsdom
// 편집기의 저장 큐 (Editor.tsx가 쓰는 것 그대로): 저장 실패, 보관 실패, 오래된 실패가 새 보관본을 덮는 경우.
import { afterEach, describe, expect, it } from "vitest";
import { createSaver, type SaverDeps } from "./noteSaver";
import { draftToOffer, keepDraft, dropDraft } from "./drafts";

/** A pretend note: writes wait until settled one by one; drafts go to localStorage like the app. */
function setup(opts: { storageFull?: boolean } = {}) {
  let text = "처음";
  const writes: { text: string; ok: () => void; fail: () => void }[] = [];
  const states: string[] = [];
  const deps: SaverDeps = {
    text: () => text,
    write: (t) =>
      new Promise<void>((ok, no) => {
        writes.push({ text: t, ok, fail: () => no(new Error("디스크 오류")) });
      }),
    keep: (t, gen) => (opts.storageFull ? "failed" : keepDraft("D:/v", "a.md", t, gen)),
    drop: (gen) => dropDraft("D:/v", "a.md", gen),
    state: (s) => void states.push(s),
    failed: () => {},
  };
  const saver = createSaver(deps);
  const type = (t: string) => {
    text = t;
    saver.edited();
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return { saver, type, writes, states, tick, draft: () => draftToOffer("D:/v", "a.md", "디스크")?.text ?? null };
}

describe("the editor's save queue", () => {
  afterEach(() => localStorage.clear());

  it("keeps the edit unsaved and refuses to go on when it cannot be kept aside either", async () => {
    const { saver, type, writes, tick } = setup({ storageFull: true });
    type("편집");
    const saved = saver.save();
    await tick();
    writes[0].fail();
    expect(await saved).toBe(false);
    expect(saver.discard()).toBe(false);
    expect(saver.pending()).toBe(true);
  });

  it("keeps a failed write aside when the editor is already gone", async () => {
    const { saver, type, writes, tick, draft } = setup();
    type("편집");
    const done = saver.dispose();
    await tick();
    writes[0].fail();
    await done;
    expect(draft()).toBe("편집");
  });

  it("an older failed write does not replace the newer text kept aside", async () => {
    const { saver, type, writes, tick, draft } = setup();
    type("A");
    const a = saver.save(); // A is being written
    type("B");
    void saver.save(); // B waits behind A
    type("C"); // C not saved yet
    await tick();
    writes[0].fail();
    expect(await a).toBe(false);
    expect(saver.discard()).toBe(true); // the user goes on: C is kept aside
    expect(draft()).toBe("C");
    const gone = saver.dispose();
    await tick();
    writes[1].fail(); // B fails after the editor went away
    await gone;
    await tick();
    expect(draft()).toBe("C");
    expect(saver.pending()).toBe(false);
  });

  it("after going on without saving, the next flush reports saved (no second question)", async () => {
    const { saver, type, writes, tick } = setup();
    type("편집");
    const s = saver.save();
    await tick();
    writes[0].fail();
    await s;
    expect(saver.discard()).toBe(true);
    expect(await saver.save()).toBe(true);
    expect(writes).toHaveLength(1);
  });

  it("keeps restored text aside until a write of it lands", async () => {
    const { saver, type, writes, tick, draft } = setup();
    keepDraft("D:/v", "a.md", "복구할 글", 1);
    type("복구할 글");
    saver.restored();
    const first = saver.save();
    await tick();
    writes[0].fail();
    await first;
    expect(draft()).toBe("복구할 글");
    const second = saver.save();
    await tick();
    writes[1].ok();
    expect(await second).toBe(true);
    expect(draft()).toBeNull();
  });

  it("is pending while a write runs, and saved after it", async () => {
    const { saver, type, writes, tick, states } = setup();
    expect(saver.pending()).toBe(false);
    type("편집");
    expect(saver.pending()).toBe(true);
    const s = saver.save();
    expect(saver.pending()).toBe(true);
    await tick();
    writes[0].ok();
    expect(await s).toBe(true);
    expect(saver.pending()).toBe(false);
    expect(states).toEqual(["saving", "saved"]);
  });

  it("holds saves until released, then writes the text as it is then", async () => {
    const { saver, type, writes, tick } = setup();
    const release = saver.hold();
    type("A");
    const a = saver.save();
    type("AB");
    const b = saver.save(true);
    await tick();
    expect(writes).toEqual([]);
    expect(saver.pending()).toBe(true);
    release();
    await tick();
    expect(writes.map((w) => w.text)).toEqual(["AB"]);
    writes[0].ok();
    expect(await a).toBe(true);
    expect(await b).toBe(true);
    expect(saver.pending()).toBe(false);
  });

  it("drops held edits released as clean (they went elsewhere), also the editor's last save", async () => {
    const { saver, type, writes, tick } = setup();
    const release = saver.hold();
    type("다른 곳에 저장된 글");
    const last = saver.dispose();
    release("clean");
    expect(await last).toBe(true);
    await tick();
    expect(writes).toEqual([]);
    expect(saver.pending()).toBe(false);
  });

  it("waits for every hold", async () => {
    const { saver, type, writes, tick } = setup();
    const r1 = saver.hold();
    const r2 = saver.hold();
    type("편집");
    void saver.save();
    r1();
    r1(); // a second call does nothing
    await tick();
    expect(writes).toEqual([]);
    r2();
    await tick();
    expect(writes.map((w) => w.text)).toEqual(["편집"]);
  });

  it("reports failure for held saves released as failed, and writes nothing", async () => {
    const { saver, type, writes, tick, states } = setup();
    const release = saver.hold();
    type("어디에도 못 둔 글");
    const last = saver.dispose();
    release("failed");
    expect(await last).toBe(false);
    await tick();
    expect(writes).toEqual([]);
    expect(states).toContain("error");
  });
});
