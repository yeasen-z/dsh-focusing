// A missing route is retried once only for read requests: replaying a 404 for a
// POST would duplicate a write or a model action. Both cases are observed
// through the Workbench's real request path.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const SOURCE = fs.readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

function load() {
  let captured;
  globalThis.window = { __ModuleLoader__: { load: value => { captured = value; } } };
  new Function(SOURCE)();
  const React = {
    createElement: () => null, Fragment: "F", useEffect: () => {}, useRef: value => ({ current: value }),
    useCallback: fn => fn, useState: initial => [initial, () => {}],
  };
  const api = captured.factory(name => { if (name === "react") return React; throw new Error(name); });
  let Workbench;
  api.apply({
    locale: { bind: () => key => key, register: () => () => {}, subscribe: () => () => {} },
    effect: fn => fn(), get: () => undefined,
    slots: { inject: (_owner, fn) => fn(), register: (options, component) => { if (options.name === "focusing.panel.body") Workbench = component; return () => {}; } },
  });
  return { Workbench };
}

test("a GET that returns 404 is retried once with a cache-buster", async () => {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET" });
    if (calls.length === 1) return { ok: false, status: 404, json: async () => ({ ok: false, reason: "not-found" }) };
    return { ok: true, status: 200, json: async () => ({ ok: true, asks: [] }) };
  };
  const { Workbench } = load();
  await Workbench.askStore.reload();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "GET");
  assert.match(calls[1].url, /[?&]_=\d+/);
});

test("a POST that returns 404 is never replayed", async () => {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET" });
    return { ok: false, status: 404, json: async () => ({ ok: false, reason: "not-found" }) };
  };
  const { Workbench } = load();
  const store = Workbench.askStore;
  store.seed([{ id: "ask-1", native: true, title: "q", status: "idle", messages: [], range: "last-30d", tags: [] }]);
  store.pick("ask-1");
  assert.equal(await store.send("继续"), false);
  assert.equal(calls.length, 1, "the write must be sent only once");
  assert.equal(calls[0].method, "POST");
});

test("a hung request is aborted at the client timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let signal;
    globalThis.fetch = (url, init = {}) => new Promise((_resolve, reject) => {
      signal = init.signal;
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
    const { Workbench } = load();
    const pending = Workbench.askStore.reload();
    assert.ok(signal, "the request was started with an abort signal");
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(300000);
    await pending;
    assert.equal(signal.aborted, true);
    assert.equal(Workbench.askStore.loadFailed(), true);
  } finally {
    t.mock.timers.reset();
  }
});
