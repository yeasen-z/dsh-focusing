// The global model settings live in ONE centered dialog, mounted at the
// workbench root. These tests pin what the user asked for: a dialog (not a
// page or a side drawer), the model chosen from a list, and the focus-guard
// content in the same place.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const SOURCE = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

function load() {
  let captured;
  globalThis.window = { __ModuleLoader__: { load: d => { captured = d; } } };
  globalThis.fetch ??= async () => ({ ok: true, json: async () => ({}) });
  const listeners = [];
  const effects = [];
  const scrim = { classList: { _on: null, toggle(_c, on) { this._on = on; } }, focus() { this.focusCount = (this.focusCount || 0) + 1; }, querySelectorAll: () => [] };
  globalThis.document = {
    __listeners: listeners, scrim,
    activeElement: null,
    addEventListener: (type, fn) => listeners.push({ type, fn }),
    removeEventListener: (type, fn) => { const i = listeners.findIndex(l => l.fn === fn); if (i >= 0) listeners.splice(i, 1); },
    body: { appendChild() {} }, createElement: () => ({ click() {}, remove() {} }),
  };
  new Function(SOURCE)();
  let states = [];
  let index = 0;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: "Fragment",
    useEffect: fn => { const dispose = fn(); if (typeof dispose === "function") effects.push(dispose); },
    useRef: v => ({ current: v ?? globalThis.document.scrim }),
    useCallback: f => f,
    useState: init => { const i = index++; if (!(i in states)) states[i] = init; return [states[i], next => { states[i] = typeof next === "function" ? next(states[i]) : next; }]; },
  };
  const api = captured.factory(n => { if (n === "react") return React; throw new Error(n); });
  const dict = {};
  let Dialog = null;
  api.apply({
    locale: { bind: () => k => dict[k] ?? k, register: (ns, l, table) => { if (l === "zh") Object.assign(dict, table); return () => {}; }, subscribe: () => () => {} },
    effect: fn => fn(), get: () => undefined,
    slots: { inject: (n, fn) => fn(), register: (o, c) => { if (o.name === "focusing.panel.body") Dialog = c.SettingsDialog; return () => {}; } },
  });
  const render = preset => {
    states = preset; index = 0;
    return Dialog({ t: k => dict[k] ?? k, subscribeLocale: () => () => {}, open: true, onClose: () => {}, ...(typeof preset === "object" && !Array.isArray(preset) ? preset : {}) });
  };
  return { render, dict, scrim, dispose: () => { while (effects.length) effects.pop()(); } };
}

const text = n => typeof n === "string" ? n : Array.isArray(n) ? n.map(text).join("") : n && typeof n === "object" ? (n.children || []).map(text).join("") : "";
const find = (n, pred, out = []) => { if (n && typeof n === "object") { if (pred(n)) out.push(n); (n.children || []).forEach(c => find(c, pred, out)); } return out; };
const deep = n => typeof n === "string" ? n : Array.isArray(n) ? n.map(deep).join("") : n && typeof n === "object" ? (n.children || []).map(deep).join("") : "";

const catalog = [{ provider: "deepseek", id: "chat", name: "DeepSeek Chat", providerName: "DeepSeek" }];
const settings = {
  source: "dsh", provider: "", model: "", persona: "You are a careful reviewer.", includeGoal: true, includeProject: true,
  includeToolArgs: true, includeToolOutput: true, loadArchived: false, maxActivities: 60, excerptChars: 400, maxTokens: 1024, timeoutMs: 60000, hasApiKey: false,
};
// States: localeTick, tab, saved, form, note, busy, test, models, providerInfo, extModels, preview, previewError.
const set = (extra = {}) => [0, extra.tab || "model", extra.saved === undefined ? settings : extra.saved, extra.form ?? null, extra.note || "", extra.busy || "", extra.test ?? null, extra.models === undefined ? catalog : extra.models, extra.providerInfo ?? [{ provider: "deepseek-account", name: "DeepSeek Account", models: [] }], extra.extModels ?? null, extra.preview ?? null, extra.previewError || ""];

test("the settings are a centered dialog with a scrim, mounted once", () => {
  const { render, dict } = load();
  const tree = render(set());
  const scrim = find(tree, n => String(n.props?.className || "").startsWith("fws-scrim"))[0];
  assert.ok(scrim, "a modal scrim must wrap the settings");
  assert.ok(!scrim.props.hidden, "it is shown while open");
  const dialog = find(tree, n => n.props?.role === "dialog")[0];
  assert.ok(dialog, "the settings must be a dialog, not a page");
  assert.equal(dialog.props["aria-modal"], "true");
  // A single global scope, stated inside the dialog.
  const all = text(tree);
  for (const key of ["settingsScope1", "settingsScope2", "settingsScope3"]) assert.ok(all.includes(dict[key]), key);
  assert.equal(all.includes("专注纠偏"), false, "retired capabilities are not promised by settings");
});

test("the model is chosen from what DSH reports; no free-text model id", () => {
  const { render, dict } = load();
  const trees = [settings.source === "dsh" ? render(set()) : null];
  const tree = trees[0];
  const selects = find(tree, n => n.type === "select");
  assert.equal(selects.length, 1, "one model select");
  const options = find(selects[0], n => n.type === "option").map(deep);
  assert.ok(options.includes(dict.modelFollowDefault), "follow the DSH default is offered");
  assert.ok(options.includes("DeepSeek Chat · DeepSeek"));
  const typed = find(tree, n => n.type === "input" && n.props?.placeholder === dict.modelFollowDefault);
  assert.equal(typed.length, 0, "the DSH model must never be a text box");
});

test("an empty catalogue explains why, instead of silently offering a text box", () => {
  const { render, dict } = load();
  const all = text(render(set({ models: [] })));
  assert.ok(all.includes(dict.noCatalogHint));
});

test("the external source reveals endpoint, a masked key and a fetchable model list", () => {
  const { render, dict } = load();
  const tree = render(set({ form: { ...settings, source: "external", endpoint: "https://api.x.com/v1/chat/completions", externalModel: "a" }, extModels: { models: ["a", "b"] } }));
  const all = text(tree);
  assert.ok(all.includes(dict.endpoint) && all.includes(dict.apiKey) && all.includes(dict.externalModel));
  const password = find(tree, n => n.type === "input" && n.props?.type === "password")[0];
  assert.equal(password.props.value, "", "the key is never pre-filled into the page");
  const fetchBtn = find(tree, n => n.type === "button" && deep(n).includes(dict.fetchModels))[0];
  assert.ok(fetchBtn, "a list can be fetched from the endpoint");
  const options = find(tree, n => n.type === "option").map(n => n.props?.value).filter(Boolean);
  assert.deepEqual(options, ["a", "b"], "fetched models become choices");
});

test("saving posts to the settings endpoint and keeps the dialog's own state", async () => {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    if (url.endsWith(".settings") && !init) return { ok: true, json: async () => ({ ok: true, settings }) };
    if (url.endsWith(".models")) return { ok: true, json: async () => ({ ok: true, models: catalog }) };
    return { ok: true, json: async () => ({ ok: true, settings: { ...settings, model: "chat", provider: "deepseek" } }) };
  };
  const { render, dict } = load();
  const tree = render(set({ form: { ...settings, provider: "deepseek", model: "chat" } }));
  const saveBtn = find(tree, n => n.type === "button" && deep(n) === dict.saveSettings)[0];
  assert.ok(saveBtn, "a save button exists");
  assert.equal(saveBtn.props.disabled, false, "an edited form can be saved");
  await saveBtn.props.onClick();
  const post = requests.find(r => r.url === "/api/dsh-focusing.settings" && r.body);
  assert.ok(post, "the save must go to the settings endpoint");
  assert.equal(post.body.settings.model, "chat");
});

test("an unchanged form cannot be saved and says so", () => {
  const { render, dict } = load();
  const tree = render(set());
  const saveBtn = find(tree, n => n.type === "button" && deep(n) === dict.saveSettings)[0];
  assert.equal(saveBtn.props.disabled, true);
  assert.ok(text(tree).includes(dict.settingsClean));
});

test("the settings dialog no longer carries the retired focus-guard tab", () => {
  const { render, dict } = load();
  const tree = render(set());
  const tabs = find(tree, n => n.props?.role === "tab").map(deep);
  assert.deepEqual(tabs, [dict.settingsTabModel, dict.settingsTabSources, dict.settingsTabInterface]);
  assert.ok(!tabs.includes(dict.settingsTabFocus), "the focus-guard content tab is gone");
  assert.equal(find(tree, n => n.type === "textarea").length, 0, "its persona editor went with it");
});

test("the sources tab holds the archived switch and the Codex import", () => {
  const { render, dict } = load();
  const switchIn = (tree, label) => find(tree, n => n.type === "label" && text(n).includes(label))[0];
  const box = (tree, label) => find(switchIn(tree, label), n => n.props?.type === "checkbox")[0];
  const off = render(set({ tab: "sources" }));
  assert.equal(box(off, dict.loadArchived).props.checked, false, "archived chats off by default");
  assert.equal(box(off, dict.codexEnable).props.checked, false, "Codex import off by default");
  assert.ok(!text(off).includes(dict.codexAuto), "location choices appear only once Codex is on");
  const on = render(set({ tab: "sources", saved: { ...settings, codexEnabled: true, codexPathMode: "auto" } }));
  assert.ok(text(on).includes(dict.codexAuto) && text(on).includes(dict.codexManual), "discover or enter a path");
  assert.equal(find(on, n => n.props?.["aria-label"] === dict.codexPath).length, 0, "no path box while discovering");
  const manual = render(set({ tab: "sources", saved: { ...settings, codexEnabled: true, codexPathMode: "manual", codexPath: "~/x" } }));
  const input = find(manual, n => n.props?.["aria-label"] === dict.codexPath)[0];
  assert.equal(input.props.value, "~/x", "a manual path is typed in");
});

test("Claude Code import has independent discovery and manual path controls", () => {
  const { render, dict } = load();
  const switchIn = (tree, label) => find(tree, n => n.type === "label" && text(n).includes(label))[0];
  const box = (tree, label) => find(switchIn(tree, label), n => n.props?.type === "checkbox")[0];
  const off = render(set({ tab: "sources" }));
  assert.equal(box(off, dict.claudeEnable).props.checked, false);
  assert.equal(box(off, dict.codexEnable).props.checked, false, "Claude and Codex are independent opt-ins");
  assert.ok(!text(off).includes(dict.claudeAutoHint));

  const on = render(set({ tab: "sources", saved: { ...settings, claudeEnabled: true, claudePathMode: "auto" } }));
  assert.ok(text(on).includes(dict.claudeAutoHint));
  assert.equal(find(on, n => n.props?.["aria-label"] === dict.claudePath).length, 0);
  const manual = render(set({ tab: "sources", saved: { ...settings, claudeEnabled: true, claudePathMode: "manual", claudePath: "~/.claude-work" } }));
  const input = find(manual, n => n.props?.["aria-label"] === dict.claudePath)[0];
  assert.equal(input.props.value, "~/.claude-work");
  assert.equal(input.props.placeholder, "~/.claude");
});

test("the connection test reports success and failure in place", async () => {
  globalThis.fetch = async (url, init) => {
    if (url.endsWith(".settings") && !init) return { ok: true, json: async () => ({ ok: true, settings }) };
    if (url.endsWith(".models")) return { ok: true, json: async () => ({ ok: true, models: catalog }) };
    return { ok: true, json: async () => ({ ok: true, settings, test: { ok: false, reason: "bad-key", detail: "HTTP 401" } }) };
  };
  const { render, dict } = load();
  const tree = render(set({ form: { ...settings, provider: "deepseek", model: "chat" } }));
  const testBtn = find(tree, n => n.type === "button" && deep(n) === dict.testConnection)[0];
  await testBtn.props.onClick();
  assert.ok(text(render(set({ test: { ok: false, reason: "bad-key", detail: "HTTP 401" } }))).includes(dict.settingsTestFailed));
});

test("Escape closes the dialog", () => {
  const { render } = load();
  render(set());
  const keydown = globalThis.document.__listeners.find(l => l.type === "keydown");
  assert.ok(keydown, "the dialog listens for keys while open");
  let closed = 0;
  const { render: again } = load();
  again({ ...set(), onClose: () => { closed++; } });
  const handler = globalThis.document.__listeners.find(l => l.type === "keydown");
  handler.fn({ key: "Escape", stopPropagation() {} });
  assert.equal(closed, 1, "Escape closes the dialog");
});

test("the dialog receives initial focus and restores the opener on close", async () => {
  const { render, scrim, dispose } = load();
  const opener = { isConnected: true, focusCount: 0, focus() { this.focusCount++; } };
  globalThis.document.activeElement = opener;
  const tree = render(set());
  const dialog = find(tree, n => n.props?.role === "dialog")[0];
  assert.equal(dialog.props.tabIndex, -1, "the dialog container is programmatically focusable");
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(scrim.focusCount, 1, "initial focus moves into the dialog");
  dispose();
  assert.equal(opener.focusCount, 1, "closing restores focus to the opener");
});

test("a silent provider is named, not just an empty dropdown", () => {
  const { render, dict } = load();
  const all = text(render(set({
    models: [],
    providerInfo: [
      { provider: "deepseek-account", name: "DeepSeek Account", models: [] },
      { provider: "routerlink", name: "RouterLink", models: [], reason: "ACCOUNT_SIGN_IN_REQUIRED", detail: "sign in first" },
    ],
  })));
  assert.ok(all.includes("DeepSeek Account"), "every provider is listed");
  assert.ok(all.includes(dict.providerNoModels), "silence without an error is explained");
  assert.ok(all.includes("RouterLink") && all.includes("ACCOUNT_SIGN_IN_REQUIRED"), "a provider error is shown verbatim");
});

test("a model id that contains a slash survives the picker", () => {
  const { render } = load();
  const models = [
    { provider: "magpie", id: "copilot/auto", name: "Auto", providerName: "Magpie" },
    { provider: "deepseek", id: "chat", name: "DeepSeek Chat", providerName: "DeepSeek" },
  ];
  const tree = render(set({ models, saved: { ...settings, provider: "magpie", model: "copilot/auto" } }));
  const select = find(tree, n => n.type === "select" && find(n, o => o.type === "option" && o.props?.value === "magpie/copilot/auto").length)[0];
  assert.ok(select, "the model is offered by its full id");
  assert.equal(select.props.value, "magpie/copilot/auto", "and the field shows it selected");

  // Choosing it must not split the model at its inner slash.
  const states = set({ models, saved: { ...settings, provider: "", model: "" } });
  const fresh = render(states);
  const picker = find(fresh, n => n.type === "select" && find(n, o => o.type === "option" && o.props?.value === "magpie/copilot/auto").length)[0];
  picker.props.onChange({ target: { value: "magpie/copilot/auto" } });
  assert.deepEqual([states[3].provider, states[3].model], ["magpie", "copilot/auto"], "provider and the whole model id are kept");
});

test("pointer focus is quiet and keyboard focus stays visible in both stylesheets", () => {
  const settings = SOURCE.match(/\.fws input:focus,\.fws select:focus,\.fws textarea:focus,[\s\S]*?border-color:var\(--fws-line-strong\)!important;background:var\(--fws-field\)!important;[\s\S]*?\}/)?.[0] ?? "";
  assert.match(settings, /outline:none!important/);
  assert.match(settings, /box-shadow:none!important/);
  const workbench = SOURCE.match(/\.fw input:focus,[^{]*\{[^}]*\}/)?.[0] ?? "";
  assert.match(workbench, /outline:none/);
  assert.match(workbench, /box-shadow:none/);
  assert.match(SOURCE, /\.fws input:focus-visible,\.fws select:focus-visible,\.fws textarea:focus-visible[^{]*\{outline:2px solid var\(--fws-accent\)!important/);
  assert.match(SOURCE, /\.fw :is\(input,textarea,select\):focus-visible\{outline:2px solid var\(--blue\)/);
  for (const [name, re] of [
    ["settings", /\.fws button:focus-visible,\.fws summary:focus-visible\{outline:2px solid var\(--fws-accent\)/],
    ["workbench", /\.fw button:focus-visible\{outline:2px solid var\(--blue\)/],
  ]) assert.match(SOURCE, re, `${name}: buttons keep a visible keyboard ring`);
});

test("the settings dialog follows the host theme tokens instead of its own light/dark palette", () => {
  const start = SOURCE.indexOf("const DIALOG_CSS=`");
  const css = SOURCE.slice(start, SOURCE.indexOf("`;", start));
  assert.doesNotMatch(SOURCE, /data-ds-dark-theme/, "the dialog does not watch the host's private theme attribute");
  assert.doesNotMatch(css, /--fws-(?:card|field|track|thumb|line|line-strong|ink|muted|hover|accent|accent-soft|primary|primary-ink|primary-hover|ok|ok-soft|bad|bad-soft|warn):#/, "every dialog colour alias resolves from a theme token at runtime");
  const scrim = css.match(/\.fws-scrim\{[\s\S]*?\}/)?.[0] ?? "";
  for (const token of [
    "--dsw-alias-bg-layer-1", "--dsw-alias-bg-base", "--dsw-alias-bg-layer-2",
    "--dsw-alias-border-l1", "--dsw-alias-border-l2", "--dsw-alias-brand-primary",
    "--dsw-alias-label-primary", "--dsw-alias-label-secondary",
    "--dsw-alias-state-success-primary", "--dsw-alias-state-error-primary", "--dsw-alias-state-warn-primary",
  ]) {
    assert.ok(scrim.includes(`var(${token})`), `dialog maps ${token}, so light and dark both come from DSH`);
  }
  assert.match(scrim, /--fws-primary:var\(--dsw-alias-label-primary\);--fws-primary-ink:var\(--dsw-alias-bg-base\)/, "filled actions use the label-on-base pair, which inverts with the theme");
});
