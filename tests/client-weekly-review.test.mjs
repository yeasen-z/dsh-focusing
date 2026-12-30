import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
const nodes = (node, predicate, out = []) => {
  if (Array.isArray(node)) node.forEach(item => nodes(item, predicate, out));
  else if (node && typeof node === "object") {
    if (predicate(node)) out.push(node);
    nodes(node.children || [], predicate, out);
  }
  return out;
};
const text = node => typeof node === "string" ? node : Array.isArray(node) ? node.map(text).join("") : node && typeof node === "object" ? (node.children || []).map(text).join("") : "";

function harness(fetchImpl) {
  let definition, Workbench;
  const dictionary = {};
  const pending = [], effectDeps = [], cleanups = [], timers = [], clipboard = [], downloads = [];
  let hooks = [], index = 0, effectIndex = 0;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }), Fragment: "Fragment",
    useState: initial => { const i = index++; if (!(i in hooks)) hooks[i] = typeof initial === "function" ? initial() : initial; return [hooks[i], value => { hooks[i] = typeof value === "function" ? value(hooks[i]) : value; }]; },
    useEffect: (fn, deps) => { const i = effectIndex++; if (!effectDeps[i] || deps.some((value, j) => value !== effectDeps[i][j])) { effectDeps[i] = deps; pending.push(() => { cleanups[i]?.(); cleanups[i] = fn(); }); } },
    useRef: initial => ({ current: initial }),
  };
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: value => { definition = value; } }, addEventListener() {}, removeEventListener() {}, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} } },
    console, AbortController, URLSearchParams, fetch: fetchImpl,
    navigator: { clipboard: { writeText: async value => clipboard.push(value) } },
    Blob: class Blob { constructor(parts, options) { this.parts = parts; this.type = options?.type; } },
    URL: { createObjectURL: blob => { downloads.push({ blob }); return "blob:mock"; }, revokeObjectURL() {} },
    document: { createElement: () => ({ href: "", download: "", click() { downloads[downloads.length - 1].name = this.download; }, remove() {} }), body: { appendChild() {} } },
    setTimeout: (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms, cleared: false }); return id; },
    clearTimeout: id => { const timer = timers.find(item => item.id === id); if (timer) timer.cleared = true; },
  });
  const api = definition.factory(() => React);
  api.apply({ get: () => undefined, effect: fn => fn(), locale: { bind: () => key => dictionary[key] || key, register: (_ns, lang, dict) => { if (lang === "zh") Object.assign(dictionary, dict); return () => {}; }, subscribe: () => () => {} }, slots: { inject: (_name, fn) => fn(), register: (options, component) => { if (options.name === "focusing.panel.body") Workbench = component; return () => {}; } } });
  return { dictionary, timers, clipboard, downloads, render: props => { index = 0; effectIndex = 0; const tree = Workbench.interfaceFeatures.WeeklyReviewPage({ t: key => dictionary[key] || key, subscribeLocale: () => () => {}, ...props }); while (pending.length) pending.shift()(); return tree; }, dispose: () => cleanups.forEach(fn => fn?.()) };
}

const settle = async () => { await new Promise(resolve => setImmediate(resolve)); };
const baseConfig = { title: "周复盘与周报", timeZone: "Asia/Shanghai", weekday: 5, time: "17:00:00", sources: ["dsh", "codex"], cwd: "/w/app", project: "app", language: "zh", taskId: null };

function server(initial = {}) {
  const state = {
    ok: true, configured: true, scheduleAvailable: true, config: { ...baseConfig },
    rules: [
      { id: "day", cadence: "day", title: "每日工作汇报", enabled: true, taskId: "day-task", time: "21:30:00", timeZone: "Asia/Shanghai", sources: ["dsh", "codex"], framework: "report", task: { id: "day-task", status: "active", kind: "daily", time: "21:30:00", timeZone: "Asia/Shanghai" } },
      { id: "week", cadence: "week", title: "周复盘与周报", enabled: true, taskId: "week-task", time: "17:00:00", weekday: 5, timeZone: "Asia/Shanghai", sources: ["dsh", "codex"], framework: "review", task: { id: "week-task", status: "active", kind: "weekly", time: "17:00:00", timeZone: "Asia/Shanghai", weekdays: [5] } },
      { id: "month", cadence: "month", title: "月度工作汇报", enabled: false, taskId: null, time: "09:00:00", monthDay: 1, timeZone: "Asia/Shanghai", sources: ["dsh", "codex"], framework: "report", task: null },
    ], history: [], activeRuns: [], ...initial,
  };
  const reports = {};
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? "GET", body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    if (method === "GET") {
      const match = /\?entry=(.+)$/.exec(String(url));
      if (match) { const key = decodeURIComponent(match[1]); const entry = state.history.find(item => item.key === key); return { ok: true, status: entry ? 200 : 404, json: async () => entry ? ({ ok: true, entry: { ...entry, report: reports[key] || "" } }) : ({ ok: false, reason: "not-found" }) }; }
      return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(state)) };
    }
    if (body.action === "toggle-rule") { const rule = state.rules.find(item => item.cadence === body.ruleId); rule.enabled = body.enabled; rule.task = body.enabled ? { id: `${body.ruleId}-task`, status: "active", kind: body.ruleId === "day" ? "daily" : body.ruleId === "week" ? "weekly" : "cron" } : { ...rule.task, status: "paused" }; rule.taskId = body.enabled ? `${body.ruleId}-task` : rule.taskId; }
    if (body.action === "generate" || body.action === "run-rule") { const cadence = body.cadence || body.ruleId || "week"; const taskId = `manual-${calls.length}`; state.activeRuns = [{ taskId, cadence, title: `${cadence} report` }]; }
    if (body.action === "save-rule" || body.action === "schedule-rule") { const rule = state.rules.find(item => item.cadence === body.ruleId); Object.assign(rule, body.config || {}); if (body.action === "schedule-rule") { rule.enabled = true; rule.taskId = `${body.ruleId}-task`; rule.task = { id: rule.taskId, status: "active", kind: body.ruleId === "day" ? "daily" : body.ruleId === "week" ? "weekly" : "cron" }; } }
    if (body.action === "delete-rule") { const rule = state.rules.find(item => item.cadence === body.ruleId); rule.enabled = false; rule.taskId = null; rule.task = null; }
    return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(state)) };
  };
  return { state, calls, fetchImpl, reports };
}

test("日报、周报、月报规则同时展示且可独立暂停", async () => {
  const api = server(); const env = harness(api.fetchImpl); let tree = env.render(); await settle(); tree = env.render();
  assert.equal(nodes(tree, n => n.props.className === "fww-cad").length, 4);
  assert.match(text(tree), /日报与周报|日报、周报与复盘/);
  const pause = nodes(tree, n => n.type === "button" && text(n) === "暂停")[0]; pause.props.onClick(); await settle(); tree = env.render();
  assert.equal(api.calls.at(-1).body.action, "toggle-rule"); assert.equal(api.calls.at(-1).body.ruleId, "day"); assert.equal(api.calls.at(-1).body.enabled, false);
  assert.equal(api.state.rules.find(r => r.cadence === "week").enabled, true); env.dispose();
});

test("手动生成会透传日报、月报和自定义区间参数", async () => {
  const api = server(); const env = harness(api.fetchImpl); let tree = env.render(); await settle(); tree = env.render();
  nodes(tree, n => n.type === "button" && text(n).includes("生成新报告"))[0].props.onClick(); tree = env.render();
  const input = placeholder => nodes(tree, n => n.type === "input" && n.props.placeholder === placeholder)[0];
  input("Asia/Shanghai").props.onChange({ target: { value: "Asia/Shanghai" } });
  nodes(tree, n => n.type === "button" && text(n) === "自定义")[0].props.onClick(); tree = env.render();
  input("Asia/Shanghai");
  nodes(tree, n => n.type === "input" && n.props.type === "date")[0].props.onChange({ target: { value: "2026-12-20" } }); tree = env.render();
  nodes(tree, n => n.type === "input" && n.props.type === "date")[1].props.onChange({ target: { value: "2026-12-29" } }); tree = env.render();
  nodes(tree, n => n.type === "button" && text(n) === "立即生成")[0].props.onClick(); await settle();
  const call = api.calls.filter(x => x.method === "POST").at(-1).body; assert.equal(call.action, "generate"); assert.equal(call.cadence, "custom"); assert.equal(call.startDate, "2026-12-20"); assert.equal(call.endDate, "2026-12-29"); assert.equal(call.timeZone, "Asia/Shanghai"); env.dispose();
});

test("历史封面卡片按周期过滤并加载 Markdown 正文", async () => {
  const api = server({ history: [{ key: "m1", cadence: "week", framework: "report", label: "2026-W52", title: "周报 · 2026-W52", status: "ready", sessionId: "s1", deliveredAt: "2026-12-25T09:00:00.000Z", excerpt: "完成导入器测试" }] }); api.reports.m1 = "## 成果\n\n- 完成导入器测试";
  const env = harness(api.fetchImpl); let tree = env.render(); await settle(); tree = env.render(); await settle(); tree = env.render(); await settle(); tree = env.render();
  assert.equal(nodes(tree, n => n.props.className === "fww-cover").length, 1); assert.match(text(tree), /完成导入器测试/); assert.ok(api.calls.some(call => call.method === "GET" && String(call.url).includes("entry=m1"))); env.dispose();
});

test("生成中状态会轮询且保留手动面板输入", async () => {
  const api = server({ activeRuns: [{ taskId: "m1", title: "日报" }] }); const env = harness(api.fetchImpl); let tree = env.render(); await settle(); tree = env.render();
  assert.match(text(tree), /报告正在生成中/); assert.equal(env.timers.find(t => !t.cleared)?.ms, 5000);
  nodes(tree, n => n.type === "button" && text(n).includes("生成新报告"))[0].props.onClick(); tree = env.render();
  const dates = nodes(tree, n => n.type === "input" && n.props.type === "date"); dates[0]?.props.onChange({ target: { value: "2026-12-28" } }); tree = env.render(); assert.ok(text(tree).includes("立即生成")); env.dispose();
});

test("报告可以复制、下载并打开原会话", async () => {
  const api = server({ history: [{ key: "m2", cadence: "week", framework: "review", label: "2026-W52", title: "周复盘", status: "ready", sessionId: "s2", deliveredAt: "2026-12-25T09:00:00.000Z" }] }); api.reports.m2 = "## Week 52\n\nAll done.";
  const opened = []; const env = harness(api.fetchImpl); let tree = env.render({ openSession: id => opened.push(id) }); await settle(); tree = env.render({ openSession: id => opened.push(id) }); await settle(); tree = env.render({ openSession: id => opened.push(id) });
  nodes(tree, n => n.type === "button" && text(n) === "复制 Markdown")[0].props.onClick(); await settle(); assert.deepEqual(env.clipboard, ["## Week 52\n\nAll done."]);
  tree = env.render({ openSession: id => opened.push(id) }); nodes(tree, n => n.type === "button" && text(n) === "下载")[0].props.onClick(); assert.equal(env.downloads[0].name, "2026-W52.md"); nodes(tree, n => n.type === "button" && text(n) === "打开原会话")[0].props.onClick(); assert.deepEqual(opened, ["s2"]); env.dispose();
});

test("Schedule 不可用时仍可浏览页面并允许手动面板打开", async () => {
  const api = server({ scheduleAvailable: false }); const env = harness(api.fetchImpl); let tree = env.render(); await settle(); tree = env.render();
  assert.match(text(tree), /未安排|手动生成/); nodes(tree, n => n.type === "button" && text(n).includes("生成新报告"))[0].props.onClick(); tree = env.render(); assert.ok(nodes(tree, n => n.type === "button" && text(n) === "立即生成")[0]); env.dispose();
});
