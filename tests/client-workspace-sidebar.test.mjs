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

function harness({ fetchImpl, session = new Map() } = {}) {
  let definition, Workbench;
  const registered = new Map();
  const dictionary = {};
  const cleanup = [];
  const services = {};
  const opened = [];
  const panels = [];
  const createdWorkspaces = [];
  const storage = new Map();
  let fetchCalls = 0;
  const fetchUrls = [];
  const timers = [];
  const documentListeners = [];
  const document = {
    activeElement: null,
    addEventListener: (type, fn) => documentListeners.push({ type, fn }),
    removeEventListener: (type, fn) => { const index = documentListeners.findIndex(item => item.type === type && item.fn === fn); if (index >= 0) documentListeners.splice(index, 1); },
  };
  const state = { hooks: [], effectDeps: [], effectCleanup: [], pending: [], index: 0, effectIndex: 0 };
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: "Fragment",
    useState: initial => { const i = state.index++; if (!(i in state.hooks)) state.hooks[i] = typeof initial === "function" ? initial() : initial; return [state.hooks[i], value => { state.hooks[i] = typeof value === "function" ? value(state.hooks[i]) : value; }]; },
    useRef: initial => { const i = state.index++; return state.hooks[i] ??= { current: initial }; },
    useEffect: (fn, deps) => {
      const i = state.effectIndex++;
      if (!state.effectDeps[i] || deps.some((value, j) => value !== state.effectDeps[i][j])) {
        state.effectDeps[i] = deps;
        state.pending.push(() => { state.effectCleanup[i]?.(); state.effectCleanup[i] = fn(); });
      }
    },
  };
  const window = {
    __ModuleLoader__: { load: value => { definition = value; } },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    sessionStorage: { getItem: key => session.get(key), setItem: (key, value) => session.set(key, value), removeItem: key => session.delete(key) },
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
  };
  vm.runInNewContext(source, {
    window, document, console, AbortController, URLSearchParams, CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    setTimeout: (fn, ms) => { const id = timers.length + 1; timers.push({ id, fn, ms, cleared: false }); return id; },
    clearTimeout: id => { const timer = timers.find(item => item.id === id); if (timer) timer.cleared = true; },
    fetch: async (url, init) => { fetchCalls += 1; fetchUrls.push(String(url)); return fetchImpl ? fetchImpl(url, init) : { ok: true, status: 200, json: async () => ({ sessions: [] }) }; },
  });
  services.uiWorkspace = { openSession: id => opened.push(id), pickDirectory: async () => "/work/new" };
  services.workspaces = { create: async input => { createdWorkspaces.push(input); return { workspaceId: "new", path: input.path, title: "new", sessionIds: [] }; } };
  services.layout = { selectPanel: id => panels.push(id) };
  const api = definition.factory(name => { if (name === "react") return React; throw new Error(`Unknown browser module: ${name}`); });
  api.apply({
    get: name => services[name],
    effect: fn => { const dispose = fn(); if (typeof dispose === "function") cleanup.push(dispose); return dispose; },
    locale: { bind: () => key => dictionary[key] || key, register: (_ns, lang, dict) => { if (lang === "zh") Object.assign(dictionary, dict); return () => {}; }, subscribe: () => () => {} },
    slots: {
      inject: (_name, fn) => { const dispose = fn(); if (typeof dispose === "function") cleanup.push(dispose); return dispose; },
      register: (options, component) => {
        const entry = { options, component };
        registered.set(options.name, entry);
        if (options.name === "focusing.panel.body") Workbench = component;
        return () => { if (registered.get(options.name) === entry) registered.delete(options.name); };
      },
    },
  });
  return {
    Workbench, registered, dictionary, opened, panels, createdWorkspaces, storage, session, services, document, documentListeners, fetchCalls: () => fetchCalls, fetchUrls, timers,
    render: (component, props) => {
      state.index = 0; state.effectIndex = 0;
      const tree = component(props);
      while (state.pending.length) state.pending.shift()();
      return tree;
    },
    dispose: () => { state.effectCleanup.forEach(fn => fn?.()); cleanup.reverse().forEach(fn => fn()); },
  };
}

const settle = async () => { await new Promise(resolve => setImmediate(resolve)); };
const t = dictionary => key => dictionary[key] || key;

test("workspace sidebar is opt-in, shadows the native region at priority -100 and restores on disable", () => {
  const env = harness();
  const features = env.Workbench.interfaceFeatures;
  features.accept({ workspaceSidebarEnabled: true });
  const entry = env.registered.get("sidebar.workspaces");
  assert.ok(entry, "the Focusing sidebar claims sidebar.workspaces");
  assert.equal(entry.options.priority, -100);
  assert.equal(entry.options.name, "sidebar.workspaces");
  assert.equal(typeof entry.options.inject().openWorkspacePage, "function");
  features.accept({ workspaceSidebarEnabled: false });
  assert.equal(env.registered.has("sidebar.workspaces"), false, "disabling returns the region to the native browser");
  features.accept({ workspaceSidebarEnabled: true });
  env.dispose();
  assert.equal(env.registered.has("sidebar.workspaces"), false, "plugin disposal also restores the native region");
});

test("AppShell owns the frame, page canvas, drawer scrim and toast for every page", () => {
  const env = harness();
  const Shell = env.Workbench.appShell.AppShell;
  let nav = false;
  const base = {
    t: t(env.dictionary), view: "records", themeId: "focusing", navOpen: false, setNavOpen: value => { nav = typeof value === "function" ? value(nav) : value; },
    mainFlush: false, sidebar: [{ type: "aside", props: { className: "page-nav" }, children: [] }],
    dialog: null, toast: "已保存",
  };
  let tree = env.render(Shell, { ...base, children: { type: "section", props: { className: "page-content" }, children: [] } });
  assert.equal(tree.props.className, "fw");
  assert.equal(tree.props["data-focusing-shell"], "records");
  assert.equal(tree.props["data-focusing-theme"], "focusing");
  const main = nodes(tree, n => n.type === "main")[0];
  assert.equal(main.props.className, "fw-main");
  assert.equal(main.props["data-focusing-page"], "records");
  assert.equal(nodes(tree, n => n.type === "aside")[0].props.className, "page-nav");
  assert.equal(nodes(tree, n => n.props.className === "fw-toast")[0].children[0], "已保存");
  assert.equal(nodes(tree, n => n.type === "button" && n.props.className === "fw-scrim").length, 0);
  nodes(tree, n => n.type === "button" && n.props.className === "fw-menu")[0].props.onClick();
  assert.equal(nav, true, "the menu button toggles the open drawer");
  tree = env.render(Shell, { ...base, navOpen: true, mainFlush: true, children: null });
  assert.equal(tree.props.className, "fw nav-open");
  assert.equal(nodes(tree, n => n.type === "main")[0].props.className, "fw-main flush");
  assert.equal(nodes(tree, n => n.props.className === "fw-menu")[0].props["aria-controls"], "focusing-navigation");
  assert.equal(nodes(tree, n => n.type === "nav")[0].props.id, "focusing-navigation");
  nodes(tree, n => n.type === "button" && n.props.className === "fw-scrim")[0].props.onClick();
  assert.equal(nav, false, "the scrim closes the open drawer");
  env.render(Shell, { ...base, navOpen: false, mainFlush: true, children: null });
  const opener = { isConnected: true, focused: 0, focus() { this.focused++; } };
  env.document.activeElement = opener;
  tree = env.render(Shell, { ...base, navOpen: true, mainFlush: true, children: null });
  const escape = env.documentListeners.find(item => item.type === "keydown");
  assert.ok(escape, "the open drawer listens for Escape");
  escape.fn({ key: "Escape", stopPropagation() {} });
  assert.equal(nav, false, "Escape closes the drawer");
  env.render(Shell, { ...base, navOpen: false, mainFlush: true, children: null });
  assert.equal(opener.focused, 1, "closing the drawer returns focus to its opener");
  env.dispose();
});

test("workspace sidebar groups DSH and imported sessions by workspace, keeps statuses and routes clicks to the right surface", async () => {
  const session = new Map();
  const env = harness({
    session,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ sessions: [
      { id: "codex:c1", source: "codex", title: "Imported fix", cwd: "/work/app/", updatedAt: 2600 },
      { id: "claude:l1", source: "claude", title: "Other project task", cwd: "/work/other", project: "other", updatedAt: 2400 },
      { id: "codex:c-old", source: "codex", title: "Archived import", cwd: "/work/app", updatedAt: 200, archived: true },
    ] }) }),
  });
  const features = env.Workbench.interfaceFeatures;
  features.accept({ workspaceSidebarEnabled: true });
  const entry = env.registered.get("sidebar.workspaces");
  const injected = entry.options.inject();
  const workspaces = {
    items: [{ workspaceId: "w1", title: "App", path: "/work/app", sessionIds: ["s1", "s2", "archived", "blank", "sub"] }],
    archivedSessionIds: ["archived"], pinnedSessionIds: ["s2"], state: "idle", phase: "ready",
  };
  const sessions = {
    ids: ["s1", "s2", "s3", "archived", "blank", "sub"],
    byId: {
      s1: { id: "s1", title: "Fix login", updatedAt: 1000, retainedBy: { mainView: 1 } },
      s2: { id: "s2", title: "Refactor API", updatedAt: 2000, retainedBy: {} },
      s3: { id: "s3", title: "Scratch notes", updatedAt: 3000, retainedBy: {} },
      archived: { id: "archived", title: "Old archived", updatedAt: 900, retainedBy: {} },
      blank: { id: "blank", title: "Blank", updatedAt: 100, blank: true, retainedBy: {} },
      sub: { id: "sub", title: "Child", updatedAt: 1100, parentId: "s1", retainedBy: {} },
    },
    phase: "ready",
  };
  const statuses = new Map([
    ["s1", { running: true, pendingInteraction: { kind: "approval" }, completionUnread: false, completionFailed: false }],
    ["s2", { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }],
    ["s3", { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: true }],
  ]);
  const props = {
    ...injected, wide: true, t: t(env.dictionary),
    useWorkspaces: selector => selector(workspaces),
    useSessions: selector => selector(sessions),
    useSessionStatus: selector => selector(statuses),
    usePanelInfo: selector => selector({ activePanelId: "focusing" }),
  };
  let tree = env.render(entry.component, props);
  await settle();
  tree = env.render(entry.component, props);
  assert.ok(env.fetchUrls.includes("/api/dsh-focusing.sidebar"));
  assert.equal(env.fetchUrls.includes("/api/dsh-focusing.state"), false, "the sidebar uses the lightweight source endpoint, not full panel state");
  assert.equal(nodes(tree, n => n.props.className === "fzws-wtitle")[0].children[0], "App");
  let sessionButtons = nodes(tree, n => n.type === "button" && n.props.className === "fzws-session");
  assert.deepEqual(sessionButtons.map(n => n.props["data-session-id"]), ["s2", "codex:c1", "s1"], "only the active workspace starts expanded");
  // Expand the remaining groups (ungrouped DSH and the virtual imported group).
  for (const chevron of nodes(tree, n => n.type === "button" && n.props.className === "fzws-chevron")) {
    if (chevron.props["aria-expanded"] === "false") chevron.props.onClick();
  }
  tree = env.render(entry.component, props);
  sessionButtons = nodes(tree, n => n.type === "button" && n.props.className === "fzws-session");
  assert.deepEqual(sessionButtons.map(n => n.props["data-session-id"]), ["s2", "codex:c1", "s1", "s3", "claude:l1"], "pinned first, then newest; archived/blank/child hidden; unmatched imports grouped separately");
  assert.equal(sessionButtons[0].props["data-active"], "false");
  assert.equal(sessionButtons.find(n => n.props["data-session-id"] === "s1").props["data-active"], "true");
  const groupTitles = nodes(tree, n => n.props.className === "fzws-wtitle").map(node => text(node));
  assert.deepEqual(groupTitles, ["App", "未分组", "other"]);
  assert.equal(text(sessionButtons.find(n => n.props["data-session-id"] === "s1")), "Fix login");
  assert.equal(text(sessionButtons.find(n => n.props["data-session-id"] === "s2")), "★Refactor API");
  assert.equal(nodes(tree, n => n.props.className === "fzws-state" && n.props["data-state"] === "unread").length, 1);
  assert.equal(text(sessionButtons.find(n => n.props["data-session-id"] === "s3")), "Scratch notes");
  assert.equal(nodes(tree, n => n.props.className === "fzws-state" && n.props["data-state"] === "failed").length, 1);
  assert.equal(text(sessionButtons.find(n => n.props["data-session-id"] === "codex:c1")), "Imported fixCodex");

  sessionButtons.find(n => n.props["data-session-id"] === "s1").props.onClick();
  assert.deepEqual(env.opened, ["s1"]);
  sessionButtons.find(n => n.props["data-session-id"] === "codex:c1").props.onClick();
  assert.deepEqual(env.panels, ["focusing"]);
  const route = JSON.parse(session.get("dsh-focusing.shell-route"));
  assert.equal(route.view, "records");
  assert.equal(route.source, "codex");
  assert.equal(route.sessionId, "codex:c1");
  assert.equal(route.workspacePath, "/work/app");

  // Opening a workspace hands a workspace target to the Focusing panel.
  const workspaceButtons = nodes(tree, n => n.props.className === "fzws-wbtn");
  workspaceButtons[0].props.onClick();
  assert.equal(JSON.parse(session.get("dsh-focusing.shell-route")).view, "workspace");
  assert.equal(JSON.parse(session.get("dsh-focusing.shell-route")).workspace.workspaceId, "w1");

  // Filtering narrows sessions/workspaces without losing the grouping.
  const input = nodes(tree, n => n.type === "input" && n.props.type === "search")[0];
  input.props.onChange({ target: { value: "Imported" } });
  tree = env.render(entry.component, props);
  assert.deepEqual(nodes(tree, n => n.type === "button" && n.props.className === "fzws-session").map(n => n.props["data-session-id"]), ["codex:c1"]);
  const clear = nodes(tree, n => n.type === "input" && n.props.type === "search")[0];
  clear.props.onChange({ target: { value: "no-such-session" } });
  tree = env.render(entry.component, props);
  assert.match(text(tree), /没有匹配的工作区或会话/);

  // Narrow rail hides the browser; add workspace uses the Host services.
  assert.equal(entry.component({ ...props, wide: false }), null);
});

test("workspace home lists only this workspace, opens DSH sessions natively and imports through records", async () => {
  const session = new Map();
  let fail = false;
  const env = harness({
    session,
    fetchImpl: async () => {
      if (fail) throw new Error("state unavailable");
      return { ok: true, status: 200, json: async () => ({ sessions: [
        { id: "s1", source: "dsh", title: "Native session", cwd: "/work/app", updatedAt: 2000 },
        { id: "codex:c1", source: "codex", title: "Imported session", cwd: "/work/app", updatedAt: 3000 },
        { id: "claude:l1", source: "claude", title: "Elsewhere", cwd: "/work/other", updatedAt: 4000 },
        { id: "s2", source: "dsh", title: "Archived", cwd: "/work/app", updatedAt: 5000, archived: true },
      ] }) };
    },
  });
  const Home = env.Workbench.interfaceFeatures.WorkspaceHome;
  const calls = { opened: [], records: [], home: 0 };
  const props = {
    workspace: { workspaceId: "w1", title: "App", path: "/work/app/" }, t: t(env.dictionary), subscribeLocale: () => () => {},
    openSession: id => calls.opened.push(id), openRecords: target => calls.records.push(target), goHome: () => { calls.home += 1; },
  };
  let tree = env.render(Home, props);
  assert.match(text(tree), /正在读取工作区/);
  await settle();
  tree = env.render(Home, props);
  assert.equal(nodes(tree, n => n.type === "h1")[0].children[0], "App");
  assert.match(text(tree), /DSH 1/);
  assert.match(text(tree), /Codex 1/);
  assert.match(text(tree), /Claude 0/);
  const rows = nodes(tree, n => n.type === "button" && n.props.className === "fzwh-row");
  assert.deepEqual(rows.map(row => nodes(row, n => n.props.className === "fzwh-row-title").map(text)[0]), ["Imported session", "Native session"]);
  assert.deepEqual(rows.map(row => nodes(row, n => n.props.className === "fzwh-src").map(text)[0]), ["Codex", "DSH"]);
  rows[0].props.onClick();
  rows[1].props.onClick();
  assert.equal(calls.records[0].source, "codex");
  assert.equal(calls.records[0].sessionId, "codex:c1");
  assert.equal(calls.records[0].workspacePath, "/work/app");
  assert.deepEqual(calls.opened, ["s1"]);
  nodes(tree, n => n.type === "button" && n.props.className === "fzwh-btn")[0].props.onClick();
  assert.equal(calls.records.at(-1).source, "dsh");
  assert.equal(calls.records.at(-1).workspacePath, "/work/app");
  nodes(tree, n => n.type === "button" && n.props.className === "fzwh-back")[0].props.onClick();
  assert.equal(calls.home, 1);

  fail = true;
  const retryTree = env.render(Home, { ...props, workspace: { workspaceId: "w2", title: "Other", path: "/work/other" } });
  await settle();
  const errored = env.render(Home, { ...props, workspace: { workspaceId: "w2", title: "Other", path: "/work/other" } });
  assert.match(text(errored), /无法读取工作区会话/);
  const retry = nodes(errored, n => n.type === "button" && n.props.className === "fzwh-btn").at(-1);
  assert.equal(text(retry), "重试");
});

test("adding a workspace goes through DSH's directory picker and workspace service", async () => {
  const env = harness();
  env.Workbench.interfaceFeatures.accept({ workspaceSidebarEnabled: true });
  const entry = env.registered.get("sidebar.workspaces");
  const props = {
    ...entry.options.inject(), wide: true, t: t(env.dictionary),
    useWorkspaces: selector => selector({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: "idle", phase: "ready" }),
    useSessions: selector => selector({ ids: [], byId: {}, phase: "ready" }),
    useSessionStatus: selector => selector(new Map()),
    usePanelInfo: selector => selector({ activePanelId: "focusing" }),
  };
  let tree = env.render(entry.component, props);
  const add = nodes(tree, n => n.type === "button" && n.props.className === "fzws-add")[0];
  assert.ok(add, "an add-workspace control is offered when the Host can manage workspaces");
  assert.equal(text(tree).includes("还没有工作区"), true);
  add.props.onClick();
  await settle();
  assert.deepEqual(env.createdWorkspaces.map(workspace => workspace.path), ["/work/new"]);
  tree = env.render(entry.component, props);
  assert.equal(nodes(tree, n => n.props.className === "fzws-notice").length, 0, "no error notice after a successful creation");
  env.dispose();
});

test("an unreadable imported source is reported in the sidebar without hiding DSH sessions", async () => {
  const env = harness({ fetchImpl: async () => { throw new Error("import unavailable"); } });
  env.Workbench.interfaceFeatures.accept({ workspaceSidebarEnabled: true });
  const entry = env.registered.get("sidebar.workspaces");
  const props = {
    ...entry.options.inject(), wide: true, t: t(env.dictionary),
    useWorkspaces: selector => selector({ items: [{ workspaceId: "w1", title: "App", path: "/w/app", sessionIds: ["s1"] }], archivedSessionIds: [], pinnedSessionIds: [], state: "idle", phase: "ready" }),
    useSessions: selector => selector({ ids: ["s1"], byId: { s1: { id: "s1", title: "Native session", updatedAt: 1000, retainedBy: {} } }, phase: "ready" }),
    useSessionStatus: selector => selector(new Map()),
    usePanelInfo: selector => selector({ activePanelId: "focusing" }),
  };
  let tree = env.render(entry.component, props);
  await settle();
  tree = env.render(entry.component, props);
  assert.match(text(tree), /导入来源暂时不可读取/);
  assert.ok(nodes(tree, n => n.type === "button" && n.props.className === "fzws-session").some(button => button.props["data-session-id"] === "s1"), "native DSH sessions still render");
  env.dispose();
});

test("the workspace sidebar refreshes itself while imported sources are still indexing", async () => {
  let calls = 0;
  const env = harness({
    fetchImpl: async url => {
      if (!String(url).includes(".sidebar")) return { ok: true, status: 200, json: async () => ({ ok: true, settings: {} }) };
      calls += 1;
      const body = calls === 1
        ? { ok: true, sessions: [], codexStatus: { enabled: true, pending: 2 }, claudeStatus: { enabled: false, pending: 0 } }
        : { ok: true, sessions: [{ id: "codex:c1", source: "codex", title: "Indexed session", cwd: "/w/app", updatedAt: 1000, archived: false }], codexStatus: { enabled: true, pending: 0 }, claudeStatus: { enabled: false, pending: 0 } };
      return { ok: true, status: 200, json: async () => body };
    },
  });
  env.Workbench.interfaceFeatures.accept({ workspaceSidebarEnabled: true });
  const entry = env.registered.get("sidebar.workspaces");
  const props = {
    ...entry.options.inject(), wide: true, t: t(env.dictionary),
    useWorkspaces: selector => selector({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: "idle", phase: "ready" }),
    useSessions: selector => selector({ ids: [], byId: {}, phase: "ready" }),
    useSessionStatus: selector => selector(new Map()),
    usePanelInfo: selector => selector({ activePanelId: "focusing" }),
  };
  let tree = env.render(entry.component, props);
  await settle();
  tree = env.render(entry.component, props);
  assert.equal(nodes(tree, n => n.props.className === "fzws-session").length, 0);
  const poll = env.timers.find(timer => !timer.cleared && timer.ms === 3000);
  assert.ok(poll, "indexing pending schedules a refresh");
  poll.fn();
  tree = env.render(entry.component, props);
  await settle();
  tree = env.render(entry.component, props);
  const sessions = nodes(tree, n => n.props.className === "fzws-session");
  assert.equal(sessions.length, 1, "the newly indexed imported session appears");
  assert.equal(sessions[0].props["data-session-id"], "codex:c1");
  assert.equal(env.timers.some(timer => !timer.cleared && timer !== poll), false, "no further poll once indexing settled");
  env.dispose();
});

test("grouping stays correct with hundreds of workspaces and imported sessions", async () => {
  const workspaces = Array.from({ length: 200 }, (_, i) => ({ workspaceId: `w${i}`, title: `W${i}`, path: `/w/p${i}`, sessionIds: [] }));
  const sessions = Array.from({ length: 400 }, (_, i) => ({ id: `codex:c${i}`, source: "codex", title: `S${i}`, cwd: `/w/p${i % 200}`, updatedAt: 1000 + i, archived: false }));
  const env = harness({
    fetchImpl: async url => String(url).includes(".sidebar")
      ? { ok: true, status: 200, json: async () => ({ ok: true, sessions, codexStatus: { pending: 0 }, claudeStatus: { pending: 0 } }) }
      : { ok: true, status: 200, json: async () => ({ ok: true, settings: {} }) },
  });
  env.Workbench.interfaceFeatures.accept({ workspaceSidebarEnabled: true });
  const entry = env.registered.get("sidebar.workspaces");
  const props = {
    ...entry.options.inject(), wide: true, t: t(env.dictionary),
    useWorkspaces: selector => selector({ items: workspaces, archivedSessionIds: [], pinnedSessionIds: [], state: "idle", phase: "ready" }),
    useSessions: selector => selector({ ids: [], byId: {}, phase: "ready" }),
    useSessionStatus: selector => selector(new Map()),
    usePanelInfo: selector => selector({ activePanelId: "focusing" }),
  };
  let tree = env.render(entry.component, props);
  await settle();
  tree = env.render(entry.component, props);
  assert.equal(nodes(tree, n => n.props.className === "fzws-wtitle").length, 200);
  const firstGroup = nodes(tree, n => n.props.className === "fzws-session").filter(button => button.props["data-session-id"].startsWith("codex:c"));
  assert.deepEqual(firstGroup.map(button => button.props["data-session-id"]).sort(), ["codex:c0", "codex:c200"], "only the first workspace's two imported sessions are expanded");
  env.dispose();
});
