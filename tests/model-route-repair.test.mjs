import test from "node:test";
import assert from "node:assert/strict";

import { repairStoredModelRoute } from "../lib/index.mjs";

function settingsStore(initial) {
  let current = { ...initial };
  const updates = [];
  return {
    updates,
    async load() { return current; },
    get() { return current; },
    async update(patch) { updates.push(patch); current = { ...current, ...patch }; return current; },
  };
}

test("waits for the llm service and repairs the stored model once it appears", async () => {
  const store = settingsStore({ source: "dsh", provider: "p", model: "m" });
  let reads = 0;
  const child = {
    get(name) {
      assert.equal(name, "llm");
      reads += 1;
      return reads < 3 ? undefined : { listModels: async () => [{ id: "m/full" }] };
    },
  };
  assert.equal(await repairStoredModelRoute(child, store, { attempts: 5, intervalMs: 5 }), true);
  assert.deepEqual(store.updates, [{ model: "m/full" }]);
  assert.equal(store.get().model, "m/full");
});

test("aborting cancels the pending wait instead of polling again", async () => {
  const store = settingsStore({ source: "dsh", provider: "p", model: "m" });
  let reads = 0;
  const child = { get: () => { reads += 1; return undefined; } };
  const controller = new AbortController();
  const pending = repairStoredModelRoute(child, store, { attempts: 100, intervalMs: 60000, signal: controller.signal });
  await new Promise(resolve => setTimeout(resolve, 15));
  controller.abort();
  const result = await Promise.race([
    pending,
    new Promise(resolve => setTimeout(() => resolve("still-waiting"), 100)),
  ]);
  assert.equal(result, false);
  assert.equal(reads, 1, "no further polling after abort");
  assert.deepEqual(store.updates, []);
});

test("an in-flight repair that finishes after abort does not write settings", async () => {
  const store = settingsStore({ source: "dsh", provider: "p", model: "m" });
  let release;
  let requested;
  const asked = new Promise(resolve => { requested = resolve; });
  const child = {
    get: () => ({
      listModels() {
        requested();
        return new Promise(resolve => { release = resolve; });
      },
    }),
  };
  const controller = new AbortController();
  const pending = repairStoredModelRoute(child, store, { attempts: 1, intervalMs: 5, signal: controller.signal });
  await asked;
  controller.abort();
  release([{ id: "m/full" }]);
  assert.equal(await pending, false);
  assert.deepEqual(store.updates, [], "a disposed plugin must not write a late repair");
});
