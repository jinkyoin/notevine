// @vitest-environment jsdom
// 서식 막대 [!] 메뉴에서 강조 상자 종류를 더하고 고치고 지운다 (SCR-04, FR-EDT-09).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../api";
import { useApp } from "../store";
import { CalloutButton } from "./FormatBar";

const clean = useApp.getState();
let root: Root;
const apply = vi.fn();
const saved = vi.spyOn(api, "setConfig");

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.innerHTML = "<div id='root'></div>";
  apply.mockClear();
  saved.mockReset().mockResolvedValue(undefined);
  useApp.setState({ config: { ...clean.config, callout_types: [] } });
  root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<CalloutButton apply={apply} disabled={false} />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  useApp.setState(clean, true);
});

const click = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(text));
const openMenu = () => click(document.querySelector('[aria-label="강조 상자"]'));
const type = (name: string, value: string) =>
  act(async () => {
    const input = document.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const types = () => useApp.getState().config.callout_types;

async function add(name: string) {
  await openMenu();
  await click(button("종류 추가"));
  await type("name", name);
}

it("adds a type, which the menu then offers", async () => {
  await add("할 일");
  await click(document.querySelector('[aria-label="초록"]'));
  await click(document.querySelector('[type="submit"]'));
  expect(types()).toEqual([{ name: "할 일", icon: "", color: "#2f9e44" }]);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await openMenu();
  await click(button("할 일"));
  expect(apply).toHaveBeenCalledOnce();
});

it("does not add a name the app has, and keeps the dialog when saving fails", async () => {
  await add("주의");
  expect(document.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled).toBe(true);
  expect(document.body.textContent).toContain("이미 있는 이름입니다");
  await type("name", "일정");
  saved.mockRejectedValueOnce(new Error("disk"));
  await click(document.querySelector('[type="submit"]'));
  expect([types(), document.querySelector<HTMLInputElement>('input[name="name"]')?.value]).toEqual([[], "일정"]);
});

it("changes and removes a type, asking before it goes", async () => {
  await act(async () => useApp.setState({ config: { ...clean.config, callout_types: [{ name: "일정", icon: "", color: "#e03131" }, { name: "회의", icon: "", color: "#e03131" }] } }));
  await openMenu();
  await click(document.querySelector('[aria-label^="\\"일정\\""]'));
  await type("icon", "★별");
  await click(document.querySelector('[type="submit"]'));
  expect(types()[0]).toEqual({ name: "일정", icon: "★", color: "#e03131" });
  await openMenu();
  await click(document.querySelector('[aria-label^="\\"일정\\""]'));
  await click(button("지우기"));
  expect(types()).toHaveLength(2);
  await act(async () => useApp.getState().confirm!.resolve(true));
  expect(types().map((t) => t.name)).toEqual(["회의"]);
});
