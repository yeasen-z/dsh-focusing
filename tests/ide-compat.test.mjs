// Host compatibility endpoint for the dsh-remote IDE-mode CSS bridge: Focusing
// only allows IDE mode against the dsh-remote versions it was verified with.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { apply } from "../lib/index.mjs";

const root = mkdtempSync(join(tmpdir(), "focusing-ide-compat-"));
const mounted = [];
after(async () => {
  await Promise.allSettled(mounted.map(handle => handle?.importedIdle?.()));
  rmSync(root, { recursive: true, force: true });
});

function mount(profile) {
  const routes = new Map();
  const services = {
    sessions: { list: () => [], get: () => undefined },
    sessionPersistence: { list: async () => [] },
    sessionController: { list: async () => ({ items: [] }) },
    sessionQuery: { readSession: async () => undefined },
    agents: { list: () => [], get: () => undefined },
    sessionTitle: { get: () => undefined },
    agentDefaultModel: { currentSelection: () => null },
    llm: { listProviders: () => [], listModels: async () => [], stream: () => { throw new Error("not used"); } },
  };
  const child = {
    get: name => services[name], on: () => {}, inject: (keys, cb) => cb(child), effect: fn => fn(),
    connection: { fetch: { register: route => { routes.set(route.path, route); return () => {}; } } },
  };
  const ctx = { get: () => undefined, on: () => {}, inject: (keys, cb) => cb(child), logger: { info() {}, warn() {} } };
  const previous = process.env.DSH_PROFILE_DIR;
  process.env.DSH_PROFILE_DIR = profile;
  let handle;
  try { handle = apply(ctx); }
  finally { if (previous === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = previous; }
  mounted.push(handle);
  return async path => (await routes.get(path).fetch(new Request(`http://host${path}`))).json();
}

function profileWith(version) {
  const profile = mkdtempSync(join(root, "profile-"));
  if (version !== undefined) {
    const dir = join(profile, "node_modules", "dsh-remote");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "dsh-remote", version }));
  }
  return profile;
}

test("the IDE compatibility endpoint reports the verified dsh-remote version", async () => {
  const call = mount(profileWith("2.9.0"));
  const result = await call("/api/dsh-focusing.ide-compat");
  assert.equal(result.ok, true);
  assert.equal(result.installed, true);
  assert.equal(result.version, "2.9.0");
  assert.equal(result.supported, true);
  assert.deepEqual(result.tested, ["2.9.0", "2.9.1"]);
  const newer = mount(profileWith("2.9.1"));
  const current = await newer("/api/dsh-focusing.ide-compat");
  assert.equal(current.installed, true);
  assert.equal(current.version, "2.9.1");
  assert.equal(current.supported, true);
});

test("an unverified dsh-remote version is unsupported and a missing install is not", async () => {
  const other = mount(profileWith("2.9.2"));
  const blocked = await other("/api/dsh-focusing.ide-compat");
  assert.equal(blocked.installed, true);
  assert.equal(blocked.version, "2.9.2");
  assert.equal(blocked.supported, false);

  const missing = mount(profileWith(undefined));
  const absent = await missing("/api/dsh-focusing.ide-compat");
  assert.equal(absent.installed, false);
  assert.equal(absent.version, null);
  assert.equal(absent.supported, true);
});
