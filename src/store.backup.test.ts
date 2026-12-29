// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { api, errorMessage } from "./api";
import { setLangForTest } from "./i18n";
import { useApp } from "./store";

const messages = () => useApp.getState().toasts.map((t) => t.message);

describe("backup that waits for its remote", () => {
  beforeEach(() => useApp.setState({ toasts: [] }));
  afterEach(() => {
    setLangForTest("ko");
    vi.restoreAllMocks();
  });

  it("says so when a second one is asked for, and lets the next one run once it gave up", async () => {
    let giveUp = (_: unknown) => {};
    const now = vi.spyOn(api, "backupNow").mockImplementationOnce(() => new Promise((_, no) => (giveUp = no)));
    const first = useApp.getState().backupNow(true);
    expect(await useApp.getState().backupNow(true)).toBe(false);
    expect(messages()).toEqual([]);
    expect(await useApp.getState().backupNow()).toBe(false);
    expect(messages()).toEqual(["앞서 시작한 백업이 아직 끝나지 않았습니다"]);

    await vi.waitFor(() => expect(now).toHaveBeenCalledTimes(1));
    giveUp({ code: "remote_stalled", message: "원격" });
    expect(await first).toBe(false);
    expect(messages()[1]).toContain("3분 동안 응답하지 않아");

    now.mockResolvedValueOnce({ committed: false, files: 0, pushed: true, pulled: false, remote_missing: false, conflict_copies: [] });
    expect(await useApp.getState().backupNow()).toBe(true);
  });

  it("is told in the language of the screen", () => {
    setLangForTest("en");
    expect(errorMessage({ code: "remote_stalled", message: "원격" })).toContain("did not respond for 3 minutes");
    expect(errorMessage({ code: "login_timeout", message: "원격" })).toContain("within 10 minutes");
  });
});
