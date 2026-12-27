// 디자인 색상: 앱 화면의 색을 묶음에서 고르거나 직접 정한다.
// 나머지 색(테두리·흐린 글자·선택 표시)을 맞추고, 읽기 어려운지 보고, 기억하는 일은 앱이 한다(theme.*).

const KEYS = [["accent", "강조색"], ["bg", "바탕"], ["sidebar", "사이드바"], ["text", "글자"]];
const MODES = [["light", "밝은 화면"], ["dark", "어두운 화면"]];
const colors = (accent, bg, sidebar, text) => ({ accent, bg, sidebar, text });

/** Without colors: the app's own. */
const PRESETS = [
  { name: "기본(보라)" },
  { name: "파랑", light: colors("#1d5fbf", "#ffffff", "#f5f8fc", "#1a1d23"), dark: colors("#8ab4f8", "#16191f", "#1c2028", "#e8ebf0") },
  { name: "초록", light: colors("#1f7a4d", "#ffffff", "#f5f9f6", "#1a1f1c"), dark: colors("#7fd1a3", "#161a18", "#1c211e", "#e8eeea") },
  { name: "주황", light: colors("#b4500f", "#ffffff", "#fcf8f4", "#211c18"), dark: colors("#f5ac73", "#1b1816", "#221e1b", "#f0ebe6") },
  { name: "분홍", light: colors("#b8336f", "#ffffff", "#fcf6f8", "#211a1d"), dark: colors("#f0a0c0", "#1b1719", "#221d1f", "#f0e9ec") },
  { name: "회색", light: colors("#4a5058", "#ffffff", "#f6f6f7", "#1c1c1f"), dark: colors("#b4bac4", "#18181b", "#1e1e21", "#ececef") },
  { name: "세피아", light: colors("#8a4b1f", "#f8f1e3", "#f0e6d2", "#3b2f24"), dark: colors("#d9b382", "#211c16", "#28221b", "#eadfcd") },
];

const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const same = (a, b) => MODES.every(([m]) => KEYS.every(([k]) => a[m][k] === b[m][k]));

/** Goes up with each drawing, so boxes changed by hand are drawn again too. */
let turn = 0;

/** `now`: the colors shown, `defaults`: the app's own, both as the app gives them. */
async function render(warnings = []) {
  const { colors: now, defaults } = await notevine.theme.get();
  const preset = (p, i) => {
    const on = same(p.light ? p : defaults, now);
    return `<button data-action="preset" data-arg="${i}">${on ? `<b>✓ ${p.name}</b>` : p.name}</button>`;
  };
  const row = ([k, label]) =>
    `<tr><td>${label}</td>${MODES.map(([m, mode]) => `<td><input type="color" name="${m}-${k}" value="${now[m][k]}" title="${mode} ${label}"></td>`).join("")}</tr>`;
  await notevine.panel.set(
    `<p><b>색 묶음</b></p><p>${PRESETS.map(preset).join(" ")}</p>` +
      `<p><b>직접 고르기</b></p><table><tr><th></th>${MODES.map(([, l]) => `<th>${l}</th>`).join("")}</tr>${KEYS.map(row).join("")}</table>` +
      `<p><button data-action="apply" data-arg="${++turn}">적용</button> <button data-action="reset">처음 색으로</button></p>` +
      warnings.map((w) => `<p>⚠ ${escapeHtml(w)}</p>`).join(""),
  );
}

async function reset() {
  await notevine.theme.reset();
  await render();
}

/** Says why when the app refuses the colors. The panel stays as it is, so what was picked can be changed. */
async function guarded(work) {
  try {
    await work();
  } catch (e) {
    await notevine.ui.toast(e.message, "error");
  }
}

notevine.panel.show("디자인 색상");
notevine.panel.onAction((action, arg, values) =>
  guarded(async () => {
    if (action === "reset") return reset();
    if (action === "preset") {
      const { light, dark } = PRESETS[Number(arg)];
      return light ? render(await notevine.theme.set({ light, dark })) : reset();
    }
    if (action !== "apply") return;
    const picked = {};
    for (const [m] of MODES) picked[m] = Object.fromEntries(KEYS.map(([k]) => [k, String(values[`${m}-${k}`])]));
    await render(await notevine.theme.set(picked));
  }),
);
notevine.commands.add({ id: "reset", name: "처음 색으로", run: () => guarded(reset) });
guarded(() => render());
