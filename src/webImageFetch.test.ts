// @vitest-environment jsdom
// FR-ATT-06: asking, fetching and replacing web pictures; failures leave the link.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("./api", async (orig) => {
  const real = await orig<typeof import("./api")>();
  return { ...real, api: { ...real.api, fetchWebImage: vi.fn(), listTree: vi.fn(async () => []) } };
});

import { api } from "./api";
import { useApp } from "./store";
import { fetchWebImages, MAX_PER_RUN, type EditTarget } from "./webImageFetch";
import { findWebImages } from "./lib/webImages";

let doc = "";
let alive = true;
const edit: EditTarget = { text: () => doc, alive: () => alive, apply: (fn) => void (doc = fn(doc)) };
const choice = vi.fn(async (): Promise<"ok" | "alt" | null> => "ok");
const fetchMock = vi.mocked(api.fetchWebImage);
const messages = () => useApp.getState().toasts.map((t) => `${t.kind}:${t.message}`);

beforeEach(() => {
  alive = true;
  useApp.setState({ toasts: [], askChoice: choice, refreshTree: vi.fn(async () => {}), vault: { root: "E:\\A" } } as never);
  fetchMock.mockImplementation(async (url: string) => {
    if (url.includes("bad")) throw { code: "system", message: "그림 파일이 아닙니다" };
    return "첨부/" + url.split("/").pop();
  });
});
afterEach(() => vi.clearAllMocks());

describe("fetching web pictures", () => {
  it("replaces each saved picture and keeps a failed one as it was", async () => {
    doc = "![로고](https://a.com/logo.png)\n![](https://a.com/bad.png)\n![로고](https://a.com/logo.png)";
    await fetchWebImages(findWebImages(doc), edit);
    expect(doc).toBe("![[첨부/logo.png|로고]]\n![](https://a.com/bad.png)\n![[첨부/logo.png|로고]]");
    expect(fetchMock).toHaveBeenCalledTimes(2); // the same address once
    expect(fetchMock).toHaveBeenCalledWith("https://a.com/logo.png", "첨부", false, "E:\\A");
    expect(messages()).toEqual(["info:웹 그림 2개를 받는 중입니다…", "info:웹 그림 1개를 첨부로 받았습니다", "error:그림을 받지 못해 링크를 그대로 두었습니다: 그림 파일이 아닙니다"]);
    expect(choice).not.toHaveBeenCalled();
  });

  it("asks before http, and can take only the https ones", async () => {
    doc = "![](http://a.com/1.png) ![](https://a.com/2.png)";
    choice.mockResolvedValueOnce("alt");
    await fetchWebImages(findWebImages(doc), edit);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(doc).toBe("![](http://a.com/1.png) ![[첨부/2.png]]");
    expect(messages()).toContain("info:https가 아닌 그림 1개는 받지 않았습니다");
  });

  it("http after a yes is fetched with http allowed; no answer fetches nothing", async () => {
    doc = "![](http://a.com/1.png)";
    choice.mockResolvedValueOnce(null);
    await fetchWebImages(findWebImages(doc), edit);
    expect(fetchMock).not.toHaveBeenCalled();
    choice.mockResolvedValueOnce("ok");
    await fetchWebImages(findWebImages(doc), edit);
    expect(fetchMock).toHaveBeenCalledWith("http://a.com/1.png", "첨부", true, "E:\\A");
    expect(doc).toBe("![[첨부/1.png]]");
  });

  it("leaves the note alone when another note is shown by then", async () => {
    doc = "![](https://a.com/1.png)";
    const before = doc;
    // Another note is opened while the picture is coming.
    fetchMock.mockImplementationOnce(async () => ((alive = false), "첨부/1.png"));
    await fetchWebImages(findWebImages(doc), edit);
    expect(doc).toBe(before);
    expect(messages().slice(-1)[0]).toContain("첨부/1.png");
    // Already another note at the start: nothing is fetched.
    fetchMock.mockClear();
    await fetchWebImages(findWebImages(doc), edit);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("takes at most a run's worth at once", async () => {
    doc = Array.from({ length: MAX_PER_RUN + 3 }, (_, i) => `![](https://a.com/${i}.png)`).join("\n");
    await fetchWebImages(findWebImages(doc), edit);
    expect(fetchMock).toHaveBeenCalledTimes(MAX_PER_RUN);
    expect(findWebImages(doc)).toHaveLength(3);
    expect(messages().slice(-1)[0]).toContain("나머지 3개");
  });

  it("stops taking pictures once another note folder is open, and never asks for it", async () => {
    doc = Array.from({ length: 6 }, (_, i) => `![](https://a.com/${i}.png)`).join("\n");
    const before = doc;
    // The folder changes while the first pictures are coming.
    let calls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (++calls === 2) useApp.setState({ vault: { root: "E:\\B" } } as never);
      await new Promise((r) => setTimeout(r, 5));
      return "첨부/" + url.split("/").pop();
    });
    alive = true;
    await fetchWebImages(findWebImages(doc), edit);
    const roots = fetchMock.mock.calls.map((c) => c[3]);
    expect(roots.every((r) => r === "E:\\A")).toBe(true);
    expect(fetchMock.mock.calls.length).toBeLessThan(6);
    expect(messages()).toContain(`error:그사이 노트나 노트 폴더가 바뀌어 그림 ${6 - fetchMock.mock.calls.length}개는 받지 않았습니다`);
    // The note in folder A is not changed from folder B.
    expect(doc).toBe(before);
  });

  it("checks again after the http question", async () => {
    doc = "![](http://a.com/1.png)";
    choice.mockImplementationOnce(async () => {
      useApp.setState({ vault: { root: "E:\\B" } } as never);
      return "ok";
    });
    await fetchWebImages(findWebImages(doc), edit);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(messages()).toContain("error:그사이 노트나 노트 폴더가 바뀌어 그림을 받지 않았습니다");
  });
});
