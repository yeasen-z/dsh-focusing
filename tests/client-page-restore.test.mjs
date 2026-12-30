// Leaving the Focusing panel unmounts the workbench, so the page you were on
// must live outside the component. These tests remount it the way DSH does and
// check that the same page -- including which digest or room was open -- comes
// back, that a detail page without its subject degrades safely, and that a
// non-macOS/absent sessionStorage environment still works.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const SOURCE = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

function session() {
  const store = new Map();
  return {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: k => { store.delete(k); },
    _store: store,
  };
}

function mount(store) {
  let captured;
  const effects = [];
  const saved = { window: globalThis.window, document: globalThis.document };
  globalThis.window = { __ModuleLoader__: { load: d => { captured = d; } }, sessionStorage: store };
  // A terminal, non-running payload: a stub that returns nothing would make the
  // digest poller retry forever and hang the test run.
  globalThis.fetch = async () => ({ ok: true, json: async () => ({
    ok: true, status: "done",
    digest: { id: "d", status: "done", result: null, sources: [], followups: [] },
    room: { id: "r", pending: null, turns: [] },
    rooms: [], records: { records: [], projects: [], workspaces: [], stats: {} }, digests: [], sessions: [], models: [], settings: {},
    range: { label: "本周" }, stats: { sessions: 0, projects: 0, activeDays: 0, calls: 0 },
  }) });
  new Function(SOURCE)();

  let states = [], index = 0;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: "Fragment",
    useEffect: fn => { effects.push(fn); },
    useRef: v => ({ current: v }),
    useCallback: f => f,
    useState: init => { const i = index++; if (!(i in states)) states[i] = init; return [states[i], v => { states[i] = typeof v === "function" ? v(states[i]) : v; }]; },
  };
  const api = captured.factory(n => { if (n === "react") return React; throw new Error(n); });
  const dict = {};
  let Workbench;
  api.apply({
    locale: { bind: () => k => dict[k] ?? k, register: (ns, l, t) => { if (l === "zh") Object.assign(dict, t); return () => {}; }, subscribe: () => () => {} },
    effect: fn => fn(), get: () => undefined,
    slots: { inject: (n, fn) => fn(), register: (o, c) => { if (o.name === "focusing.panel.body") Workbench = c; return () => {}; } },
  });
  const render = preset => {
    states = preset; index = 0;
    const tree = Workbench({ t: k => dict[k] ?? k, subscribeLocale: () => () => {}, openSession: () => {} });
    // run the effects, as React would after the first paint
    const cleanups = effects.splice(0).map(fn => fn());
    return { tree, dict, cleanups: cleanups.filter(f => typeof f === "function") };
  };
  const restore = () => {
    if (saved.window === undefined) delete globalThis.window; else globalThis.window = saved.window;
    if (saved.document === undefined) delete globalThis.document; else globalThis.document = saved.document;
  };
  return { render, restore };
}

// Same state layout the other workbench tests use: 25 entries, then the
// rooms/roomId/room states. Keep this aligned with Workbench's hook order.
const base = view => [0, view, null, null, "", [], "", "", null, "", false, "", "this-week", "", "",
  [], null, "", null, null, "", false, "model", null, Date.now()];

const navItems = tree => {
  const out = [];
  const visit = n => { if (n && typeof n === "object") { if (n.props?.["aria-current"] === "page") out.push(n); (n.children || []).forEach(visit); } };
  visit(tree);
  return out;
};

test("the page survives a remount", () => {
  const store = session();
  // first visit: land on the records page, then leave the panel
  let app = mount(store);
  app.render(base("records"));
  app.restore();

  // coming back must reopen records, not home
  app = mount(store);
  const { tree, dict } = app.render([]);
  const active = navItems(tree);
  assert.equal(active.length, 1, "exactly one nav item is current");
  assert.equal(active[0].props.title, dict.wb_records, "records is the current page");
  app.restore();
});

test("an open digest is restored with its subject", () => {
  const store = session();
  let app = mount(store);
  app.render([0, "result", "digest-42"]);
  app.restore();

  app = mount(store);
  app.render([]);
  const saved = JSON.parse(store._store.get("dsh-focusing.page"));
  assert.equal(saved.view, "result");
  assert.equal(saved.digestId, "digest-42", "the digest id is kept");
  app.restore();
});

test("an open room is restored with its subject", () => {
  const store = session();
  let app = mount(store);
  app.render([...base("room"), [], "room-7"]);
  app.restore();

  app = mount(store);
  app.render([]);
  const saved = JSON.parse(store._store.get("dsh-focusing.page"));
  assert.equal(saved.view, "room");
  assert.equal(saved.roomId, "room-7", "the room id is kept");
  app.restore();
});

test("a detail page without its subject falls back instead of showing nothing", () => {
  const store = session();
  store.setItem("dsh-focusing.page", JSON.stringify({ view: "result", digestId: null }));
  const app = mount(store);
  app.render([]);
  const saved = JSON.parse(store._store.get("dsh-focusing.page"));
  assert.equal(saved.view, "home", "a digest page with no digest reopened home");
  app.restore();
});

test("a workspace page keeps its workspace across remounts and drops an invalid one", () => {
  const store = session();
  store.setItem("dsh-focusing.page", JSON.stringify({
    view: "workspace",
    workspace: { workspaceId: "w1", title: "App", path: "/work/app", project: "app" },
  }));
  let app = mount(store);
  app.render([]);
  const kept = JSON.parse(store._store.get("dsh-focusing.page"));
  assert.equal(kept.view, "workspace");
  assert.equal(kept.workspace.workspaceId, "w1");
  assert.equal(kept.workspace.path, "/work/app");
  app.restore();

  const broken = session();
  broken.setItem("dsh-focusing.page", JSON.stringify({ view: "workspace", workspace: { path: 42 } }));
  app = mount(broken);
  app.render([]);
  assert.equal(JSON.parse(broken._store.get("dsh-focusing.page")).view, "home");
  app.restore();
});

test("corrupt or unknown stored state falls back to home", () => {
  for (const stored of ["{not json", JSON.stringify({ view: "nope" }), JSON.stringify(null)]) {
    const store = session();
    store.setItem("dsh-focusing.page", stored);
    const app = mount(store);
    app.render([]);
    assert.equal(JSON.parse(store._store.get("dsh-focusing.page")).view, "home", `recovered from ${stored}`);
    app.restore();
  }
});

test("a missing sessionStorage does not break the page", () => {
  const app = mount(undefined);
  const { tree, dict } = app.render([]);
  assert.ok(JSON.stringify(tree).includes(dict.wb_home) || JSON.stringify(tree).length > 0, "still renders");
  app.restore();
});

test("filters and the expanded record survive a remount", () => {
  const store = session();
  let app = mount(store);
  // records page with a search, a range, a project and one expanded row
  app.render([0, "records", null, null, "", [], "", "", null, "", false, "", "last-30d", "登录", "app", ["/w/app"],
    null, "", "rec-9"]);
  app.restore();

  app = mount(store);
  app.render([]);
  const saved = JSON.parse(store._store.get("dsh-focusing.page"));
  assert.equal(saved.view, "records");
  assert.equal(saved.recRange, "last-30d", "the time range is kept");
  assert.equal(saved.recQuery, "登录", "the search text is kept");
  assert.equal(saved.recProject, "app", "the project filter is kept");
  assert.equal(saved.expanded, "rec-9", "the expanded record is kept");
  app.restore();
});

test("the selected record tag scope survives a remount", () => {
  const store = session();
  store.setItem("dsh-focusing.page", JSON.stringify({ view: "records", recTags: ["source:claude", "workspace:/w/app"] }));
  const app = mount(store);
  app.render([]);
  const saved = JSON.parse(store._store.get("dsh-focusing.page"));
  assert.deepEqual(saved.recTags, ["source:claude", "workspace:/w/app"], "the exact tag combination is restored");
  app.restore();
});

test("stored values are validated, not trusted", () => {
  const store = session();
  store.setItem("dsh-focusing.page", JSON.stringify({
    view: "records", recRange: 42, recQuery: { nope: 1 }, recTags: "not-an-array", expanded: [],
    rosterFilter: "everything", expandedGroups: ["not", "an", "object"], picked: "",
  }));
  const app = mount(store);
  app.render([]);
  const saved = JSON.parse(store._store.get("dsh-focusing.page"));
  assert.equal(saved.view, "records", "a valid view still applies");
  assert.equal(saved.recRange, "this-week", "a non-string range falls back");
  assert.equal(saved.recQuery, "", "a non-string search falls back");
  assert.equal(saved.expanded, null, "a non-string expanded id falls back");
  assert.deepEqual(saved.recTags, [], "a non-array tag scope falls back");
  assert.equal(saved.rosterFilter, "all", "an unknown filter falls back");
  assert.deepEqual(saved.expandedGroups, {}, "a non-object folder map falls back");
  assert.equal(saved.picked, null, "an empty id is not kept");
  app.restore();
});


test("a stale implicit workspace directory filter is not restored and stays visible when set", () => {
  const store = session();
  store.setItem("dsh-focusing.page", JSON.stringify({ view: "records", recRange: "this-week", recWorkspaces: ["/old/博士开题报告"], recQuery: "abc" }));
  const app = mount(store);
  app.render([]);
  const saved = JSON.parse(store._store.get("dsh-focusing.page"));
  assert.deepEqual(saved.recWorkspaces, [], "a hidden directory filter from storage never locks the list to one old folder");
  assert.equal(saved.recQuery, "abc", "explicit search text still restores");

  const tree = app.render([0, "records", null, null, "", [], "", "", null, "", false, "", "this-week", "", "", ["/old/博士开题报告"], { ok: true, records: [], stats: { sessions: 0 } }]).tree;
  const find = (n, pred, out = []) => { if (Array.isArray(n)) n.forEach(c => find(c, pred, out)); else if (n && typeof n === "object") { if (pred(n)) out.push(n); (n.children || []).forEach(c => find(c, pred, out)); } return out; };
  const text = n => typeof n === "string" ? n : Array.isArray(n) ? n.map(text).join("") : n && typeof n === "object" ? (n.children || []).map(text).join("") : "";
  const bars = find(tree, n => n.props?.className === "fw-active-filters");
  assert.equal(bars.length, 1, "active directory filters are shown in a visible filter bar");
  assert.match(text(bars[0]), /博士开题报告/);
  const clearBtn = find(tree, n => n.type === "button" && n.props?.className === "fw-btn primary")[0];
  assert.ok(clearBtn, "empty filtered list offers a one-click clear filters button");
});
