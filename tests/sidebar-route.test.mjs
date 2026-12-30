// The workspace sidebar stays mounted in the DSH shell, so its source endpoint
// must return only the imported rows it needs -- never the full panel state.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { apply } from "../lib/index.mjs";

const root = mkdtempSync(join(tmpdir(), "focusing-sidebar-route-"));
const pending = [];
after(async () => {
  await Promise.allSettled(pending.map(read => Promise.resolve().then(read)));
  rmSync(root, { recursive: true, force: true });
});
const STATE = "/api/dsh-focusing.state";
const SIDEBAR = "/api/dsh-focusing.sidebar";
const SETTINGS = "/api/dsh-focusing.settings";

function codexHome() {
  const home = join(root, "codex");
  const day = join(home, "sessions", "2026", "12", "20");
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, "rollout-2026-12-20T10-00-00-c1.jsonl"), [
    JSON.stringify({ timestamp: "2026-12-20T02:00:00.000Z", type: "session_meta", payload: { id: "c1", cwd: "/w/proj" } }),
    JSON.stringify({ timestamp: "2026-12-20T02:00:01.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "sidebar fixture" }] } }),
  ].join("\n"));
  return home;
}

function mount() {
  const routes = new Map();
  const services = {
    sessions: { list: () => [], get: () => undefined },
    sessionPersistence: { list: async () => [] },
    sessionController: { list: async () => ({ items: [] }) },
    sessionQuery: { readSession: async () => undefined },
    agents: { list: () => [], get: () => undefined },
    sessionTitle: { get: () => undefined },
    agentDefaultModel: { currentSelection: () => null },
    llm: { listProviders: () => [], listModels: async () => [], stream: () => {} },
  };
  const child = {
    get: name => services[name], on: () => {}, inject: (keys, cb) => cb(child), effect: fn => fn(),
    connection: { fetch: { register: route => { routes.set(route.path, route); return () => {}; } } },
  };
  const ctx = { get: () => undefined, on: () => {}, inject: (keys, cb) => cb(child), logger: { info: () => {}, warn: () => {} } };
  const previous = process.env.DSH_PROFILE_DIR;
  process.env.DSH_PROFILE_DIR = mkdtempSync(join(root, "profile-"));
  let handle;
  try { handle = apply(ctx); } finally {
    if (previous === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = previous;
  }
  pending.push(() => handle?.codexIdle?.());
  const get = async path => (await routes.get(path).fetch(new Request(`http://host${path}`))).json();
  const post = async (path, body) => (await routes.get(path).fetch(new Request(`http://host${path}`, { method: "POST", body: JSON.stringify(body) }))).json();
  return {
    sidebar: () => get(SIDEBAR),
    state: () => get(STATE),
    save: settings => post(SETTINGS, { settings }),
  };
}

test("sidebar endpoint is opt-in, returns only minimal imported rows, and reports source status", async () => {
  process.env.CODEX_HOME = codexHome();
  const h = mount();
  const initial = await h.sidebar();
  assert.equal(initial.ok, true);
  assert.deepEqual(initial.sessions, []);
  assert.equal(initial.codexStatus.enabled, false);
  assert.equal(initial.settingsSummary, undefined, "the sidebar does not ship panel settings");
  assert.equal(initial.analysis, undefined);

  await h.save({ codexEnabled: true });
  let body = await h.sidebar();
  for (let i = 0; i < 100 && !body.sessions.length; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 50));
    body = await h.sidebar();
  }
  assert.equal(body.ok, true);
  assert.equal(body.sessions.length, 1);
  assert.deepEqual(Object.keys(body.sessions[0]).sort(), ["archived", "cwd", "id", "project", "source", "title", "updatedAt"]);
  assert.equal(body.sessions[0].id, "codex:c1");
  assert.equal(body.sessions[0].source, "codex");
  assert.equal(body.sessions[0].cwd, "/w/proj");
  assert.equal(body.sessions[0].archived, false);
  assert.equal(body.codexStatus.enabled, true);
  assert.equal(body.codexStatus.pending, 0);

  const state = await h.state();
  assert.ok(Array.isArray(state.sessions) && state.sessions.length >= 1, "the full panel state route still works");
});
