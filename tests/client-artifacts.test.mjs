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
  const pending = [], cleanups = [];
  let hooks = [], index = 0, effectIndex = 0;
  const effectDeps = [];
  const clipboard = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: "Fragment",
    useState: initial => { const i = index++; if (!(i in hooks)) hooks[i] = typeof initial === "function" ? initial() : initial; return [hooks[i], value => { hooks[i] = typeof value === "function" ? value(hooks[i]) : value; }]; },
    useEffect: (fn, deps) => { const i = effectIndex++; if (!effectDeps[i] || deps.some((value, j) => value !== effectDeps[i][j])) { effectDeps[i] = deps; pending.push(() => { cleanups[i]?.(); cleanups[i] = fn(); }); } },
    useRef: initial => ({ current: initial }),
  };
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: value => { definition = value; } }, addEventListener() {}, removeEventListener() {}, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} } },
    console, AbortController, URLSearchParams, setTimeout, clearTimeout, fetch: fetchImpl,
    navigator: { clipboard: { writeText: async value => { clipboard.push(value); } } },
  });
  const api = definition.factory(() => React);
  api.apply({
    get: () => undefined, effect: fn => fn(),
    locale: { bind: () => key => dictionary[key] || key, register: (_ns, lang, dict) => { if (lang === "zh") Object.assign(dictionary, dict); return () => {}; }, subscribe: () => () => {} },
    slots: { inject: (_name, fn) => fn(), register: (options, component) => { if (options.name === "focusing.panel.body") Workbench = component; return () => {}; } },
  });
  return {
    dictionary, clipboard,
    render: (props = {}) => {
      index = 0; effectIndex = 0;
      const Page = Workbench.interfaceFeatures.ArtifactsPage;
      const tree = Page({ t: key => dictionary[key] || key, subscribeLocale: () => () => {}, ...props });
      while (pending.length) pending.shift()();
      return tree;
    },
    dispose: () => { cleanups.forEach(fn => fn?.()); },
  };
}
const settle = async () => { await new Promise(resolve => setImmediate(resolve)); };
const btn = (tree, label) => nodes(tree, n => n.type === "button" && text(n).includes(label))[0];

function localFile(extra) {
  return { path: "/w/a/file", name: "file", ext: "html", kind: "html", delivered: true, source: "dsh", sessionId: "s1", sessionTitle: "Demo session", location: "local", localAvailable: true, lastAt: Date.now(), size: 2048, ...extra };
}

/** Mock server handling catalog list, inline bytes and POST file actions. */
function mockFetch({ artifacts, texts = {}, posts = [], archives = {}, entries = {}, apps = [] }) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method, body });
    if (method === "GET") {
      const parsed = new URL(String(url), "http://local");
      const p = parsed.searchParams.get("path") || "";
      const content = texts[p] ?? "";
      return { ok: true, status: 200, text: async () => content, json: async () => ({ ok: true, artifacts, hidden: 2, tempCount: artifacts.filter(a => a.isTemp).length, remoteUnsynced: 0, total: artifacts.length }) };
    }
    posts.push(body);
    if (body.action === "applications") return { ok: true, status: 200, json: async () => ({ ok: true, applications: apps }) };
    if (body.action === "archive") return { ok: true, status: 200, json: async () => archives[body.path] || { ok: false, reason: "preview-failed", detail: "no archive fixture" } };
    if (body.action === "archive-entry") {
      const t = entries[`${body.path}::${body.entry}`];
      return { ok: true, status: 200, json: async () => t !== undefined ? ({ ok: true, name: body.entry, text: t }) : ({ ok: false, reason: "preview-failed", detail: "entry missing" }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, action: body.action }) };
  };
  return { impl, calls, posts };
}

test("cards state viewing capability clearly: 页内可看, 应用打开, 远端未同步", async () => {
  const artifacts = [
    localFile({ path: "/w/a/page.html", name: "page.html", ext: "html", kind: "html", size: 10240 }),
    localFile({ path: "/w/a/slides.pptx", name: "slides.pptx", ext: "pptx", kind: "doc", delivered: false, created: true }),
    localFile({ path: "/w/a/data.zip", name: "data.zip", ext: "zip", kind: "file" }),
    localFile({ path: "/w/a/book.xlsx", name: "book.xlsx", ext: "xlsx", kind: "sheet" }),
    { path: "/data2/remote/only.pdf", mirrorPath: "/m/only.pdf", remotePath: "/data2/remote/only.pdf", remoteHost: "192.168.10.126", remoteUser: "root", remoteLabel: "root@192.168.10.126:/data2/remote/only.pdf", name: "only.pdf", ext: "pdf", kind: "pdf", delivered: true, source: "dsh", sessionId: "s9", location: "remote", localAvailable: false, lastAt: Date.now() },
  ];
  const m = mockFetch({ artifacts });
  const env = harness(m.impl);
  let tree = env.render();
  assert.match(text(tree), /正在读取交付物…/);
  await settle(); tree = env.render();
  const rows = nodes(tree, n => n.props.className === "fwa-item");
  assert.equal(rows.length, 5);
  assert.equal(nodes(rows[0], n => n.props.className === "fwa-name")[0].children[0], "page.html");
  assert.equal(nodes(rows[0], n => n.props.className === "fwa-path")[0].children[0], "/w/a/page.html");
  assert.match(text(rows[0]), /页内可看/);
  assert.match(text(rows[0]), /页内预览/);
  assert.match(text(rows[1]), /应用打开/);
  assert.match(text(rows[1]), /用默认应用打开/);
  assert.doesNotMatch(text(rows[1]), /页内预览/);
  assert.ok(btn(rows[2], "看包内文件"));
  assert.ok(btn(rows[3], "查看表格"));
  assert.match(text(rows[4]), /远端未同步/);
  assert.equal(nodes(rows[4], n => n.type === "button" && text(n) === "页内预览").length, 0);

  // Summary filter card "需用应用打开" filters and shows a visible active-filter bar with clear-all.
  nodes(tree, n => n.type === "button" && n.props["data-filter"] === "app")[0].props.onClick();
  tree = env.render();
  assert.equal(nodes(tree, n => n.props.className === "fwa-item").length, 1);
  const activeBar = nodes(tree, n => n.props.className === "fwa-activebar")[0];
  assert.ok(activeBar, "filtering always shows a visible indicator bar");
  btn(activeBar, "清除全部筛选").props.onClick();
  tree = env.render();
  assert.equal(nodes(tree, n => n.props.className === "fwa-item").length, 5);
  env.dispose();
});

test("inline preview opens in a centered modal dialog with mode tabs, browser open and close controls", async () => {
  const artifacts = [localFile({ path: "/w/a/page.html", name: "page.html", ext: "html" })];
  const m = mockFetch({ artifacts, texts: { "/w/a/page.html": "<h1>Hello</h1>" } });
  const env = harness(m.impl);
  let tree = env.render(); await settle(); tree = env.render();

  btn(tree, "页内预览").props.onClick(); tree = env.render();
  let dialogs = nodes(tree, n => n.props.role === "dialog");
  assert.equal(dialogs.length, 1, "clicking Preview opens a modal right in front of the user");
  assert.match(text(dialogs[0]), /页内查看方式/);
  assert.match(text(dialogs[0]), /本机打开/);
  assert.ok(btn(dialogs[0], "在浏览器打开"), "HTML explicitly offers Open in browser");
  assert.equal(nodes(dialogs[0], n => n.props.className === "fwa-view-frame").length, 1);

  // Switch to HTML source tab: fetches text and displays it.
  btn(dialogs[0], "HTML 源码").props.onClick();
  tree = env.render(); await settle(); tree = env.render();
  dialogs = nodes(tree, n => n.props.role === "dialog");
  assert.ok(text(dialogs[0]).includes("<h1>Hello</h1>"));

  // Open in browser posts action open for the local target path.
  btn(dialogs[0], "在浏览器打开").props.onClick(); await settle();
  assert.ok(m.posts.some(p => p.action === "open" && p.path === "/w/a/page.html"));

  // Close button dismisses the dialog.
  const closeBtn = nodes(dialogs[0], n => n.type === "button" && text(n).startsWith("关闭"))[0];
  closeBtn.props.onClick(); tree = env.render();
  assert.equal(nodes(tree, n => n.props.role === "dialog").length, 0);
  env.dispose();
});

test("CSV renders as a real table with header and quoted fields", async () => {
  const artifacts = [localFile({ path: "/w/a/data.csv", name: "data.csv", ext: "csv", kind: "sheet" })];
  const m = mockFetch({ artifacts, texts: { "/w/a/data.csv": '姓名,备注\n"张三, A","含,逗号"\n李四,95\n' } });
  const env = harness(m.impl);
  let tree = env.render(); await settle(); tree = env.render();
  btn(tree, "页内预览").props.onClick(); tree = env.render(); await settle(); tree = env.render();
  const table = nodes(tree, n => n.props.className === "fwa-table")[0];
  assert.ok(table, "CSV preview renders a table, not raw comma text");
  assert.ok(text(table).includes("张三, A"));
  assert.ok(text(tree).includes("首行为表头"));
  env.dispose();
});

test("ZIP archive preview lists internal files and reads a single text entry without extracting", async () => {
  const artifacts = [localFile({ path: "/w/a/handoff.zip", name: "handoff.zip", ext: "zip", kind: "file" })];
  const zipData = {
    "/w/a/handoff.zip": {
      ok: true, kind: "zip", totalFiles: 2, totalEntries: 2, totalBytes: 300, truncated: false,
      entries: [
        { name: "README.md", size: 200, isDir: false, textLike: true },
        { name: "bin/weights.bin", size: 100, isDir: false, textLike: false },
      ],
    },
  };
  const entries = { "/w/a/handoff.zip::README.md": "# 包内说明\n直接读取成功" };
  const m = mockFetch({ artifacts, archives: zipData, entries });
  const env = harness(m.impl);
  let tree = env.render(); await settle(); tree = env.render();
  btn(tree, "看包内文件").props.onClick(); tree = env.render(); await settle(); tree = env.render();
  assert.match(text(tree), /README\.md/);
  assert.match(text(tree), /不会解压或改动磁盘文件/);
  assert.equal(nodes(tree, n => n.type === "button" && text(n) === "查看内容").length, 1, "only text-like files offer View text");

  btn(tree, "查看内容").props.onClick(); tree = env.render(); await settle(); tree = env.render();
  assert.ok(text(tree).includes("直接读取成功"));
  assert.ok(m.posts.some(p => p.action === "archive-entry" && p.entry === "README.md"));

  btn(tree, "← 返回包内文件清单").props.onClick(); tree = env.render();
  assert.ok(text(tree).includes("README.md"));
  env.dispose();
});

test("XLSX preview renders worksheet rows and switches sheets", async () => {
  const artifacts = [localFile({ path: "/w/a/book.xlsx", name: "book.xlsx", ext: "xlsx", kind: "sheet" })];
  const archives = { "/w/a/book.xlsx": { ok: true, kind: "xlsx", sheets: [
    { name: "评分表", totalRows: 2, rows: [["姓名", "分数"], ["张三", "98"]] },
    { name: "汇总", totalRows: 1, rows: [["平均分", "98"]] },
  ] } };
  const m = mockFetch({ artifacts, archives });
  const env = harness(m.impl);
  let tree = env.render(); await settle(); tree = env.render();
  btn(tree, "查看表格").props.onClick(); tree = env.render(); await settle(); tree = env.render();
  assert.ok(text(tree).includes("张三"));
  btn(tree, "汇总").props.onClick(); tree = env.render();
  assert.ok(text(tree).includes("平均分"));
  env.dispose();
});

test("Open with menu queries real applications and opens the chosen app with application id", async () => {
  const artifacts = [localFile({ path: "/w/a/deck.pptx", name: "deck.pptx", ext: "pptx", kind: "doc" })];
  const apps = [{ id: "com.microsoft.Powerpoint", name: "Microsoft PowerPoint", default: true, icon: null }, { id: "com.kingsoft.wpsoffice.mac", name: "WPS Office", default: false, icon: null }];
  const m = mockFetch({ artifacts, apps });
  const env = harness(m.impl);
  let tree = env.render(); await settle(); tree = env.render();
  btn(tree, "打开方式").props.onClick(); tree = env.render(); await settle(); tree = env.render();
  assert.ok(btn(tree, "WPS Office"), "menu lists installed handlers returned by desktopFiles");
  btn(tree, "WPS Office").props.onClick(); await settle();
  assert.ok(m.posts.some(p => p.action === "open" && p.application === "com.kingsoft.wpsoffice.mac"));
  env.dispose();
});

test("more menu copies path and opens source session; temp files stay tucked behind a visible toggle", async () => {
  const artifacts = [
    localFile({ path: "/w/app/report.pdf", name: "report.pdf", ext: "pdf", kind: "pdf" }),
    localFile({ path: "/tmp/show/home.png", name: "home.png", ext: "png", kind: "image", isTemp: true }),
  ];
  const m = mockFetch({ artifacts });
  const env = harness(m.impl);
  const opened = [];
  let tree = env.render({ openSession: item => opened.push(item) }); await settle(); tree = env.render({ openSession: item => opened.push(item) });
  assert.equal(nodes(tree, n => n.props.className === "fwa-item").length, 1);
  assert.match(text(tree), /已收起 1 个位于 \/tmp 等临时目录/);

  // Open more menu on first card and copy its path.
  const firstCard = nodes(tree, n => n.props.className === "fwa-item")[0];
  nodes(firstCard, n => n.props["aria-label"] === "更多操作")[0].props.onClick(); tree = env.render({ openSession: item => opened.push(item) });
  btn(tree, "复制路径").props.onClick(); await settle();
  assert.deepEqual([...env.clipboard], ["/w/app/report.pdf"]);

  tree = env.render({ openSession: item => opened.push(item) });
  nodes(tree, n => n.props["aria-label"] === "更多操作")[0].props.onClick();
  tree = env.render({ openSession: item => opened.push(item) });
  const moreMenuSession = btn(tree, "打开原会话");
  moreMenuSession.props.onClick();
  assert.equal(opened.length, 1);

  btn(tree, "显示").props.onClick(); tree = env.render({ openSession: item => opened.push(item) });
  assert.equal(nodes(tree, n => n.props.className === "fwa-item").length, 2);
  env.dispose();
});

test("artifacts page explains an unavailable load, recovers via retry, and never mentions 周复盘 while loading", async () => {
  let fail = true;
  const env = harness(async () => {
    if (fail) throw new Error("artifacts down");
    return { ok: true, status: 200, json: async () => ({ ok: true, artifacts: [], hidden: 0, total: 0, truncated: false }) };
  });
  let tree = env.render();
  assert.match(text(tree), /正在读取交付物/);
  assert.doesNotMatch(text(tree), /周复盘/);
  await settle(); tree = env.render();
  assert.match(text(tree), /无法读取交付物/);
  fail = false;
  btn(tree, "重试").props.onClick();
  tree = env.render(); await settle(); tree = env.render();
  assert.match(text(tree), /还没有可展示的交付物/);
  env.dispose();
});
