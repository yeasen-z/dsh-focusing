// Settings are read from disk when the store is made, so a request that arrives
// right after a restart sees what the user saved, not the defaults.
import { mkdtempSync, writeFileSync, rmSync, readFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { createSettingsStore } from "../lib/settings-store.mjs";

function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), "focusing-settings-"));
  return { dir, file: join(dir, "dsh-focusing.analysis.json") };
}

test("a saved Codex setting is visible to the very first read after a restart", async () => {
  const { dir, file } = tempFile();
  try {
    const first = createSettingsStore({ file });
    await first.save({ codexEnabled: true, claudeEnabled: true, claudePathMode: "manual", claudePath: "~/.claude-work", activityIncludeExternal: true });
    // A new store, as after a restart: no await before the first read.
    const restarted = createSettingsStore({ file });
    assert.equal(restarted.get().codexEnabled, true, "not the default false");
    assert.equal(restarted.view().activityIncludeExternal, true);
    assert.equal(restarted.get().claudeEnabled, true);
    assert.equal(restarted.get().claudePathMode, "manual");
    assert.equal(restarted.get().claudePath, "~/.claude-work");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing settings file means defaults, and a corrupt one does not break the store", () => {
  const { dir, file } = tempFile();
  try {
    const defaults = createSettingsStore({ file }).get();
    assert.equal(defaults.codexEnabled, false, "missing file: Codex defaults to off");
    assert.equal(defaults.claudeEnabled, false, "missing file: Claude defaults to off");
    writeFileSync(file, "{ not json");
    const store = createSettingsStore({ file, logger: () => {} });
    assert.equal(store.get().codexEnabled, false, "corrupt file: defaults, not a crash");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the API key stays out of view() responses, and is kept on disk for the plugin", async () => {
  const { dir, file } = tempFile();
  try {
    const store = createSettingsStore({ file });
    await store.save({ apiKey: "sk-secret-123" });
    assert.equal(JSON.stringify(store.view()).includes("sk-secret-123"), false);
    assert.ok(readFileSync(file, "utf8").includes("sk-secret-123"), "the key is stored on disk for the plugin to use");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saved settings are private and replaced atomically without temporary leftovers", async () => {
  const { dir, file } = tempFile();
  try {
    const nested = join(dir, "profile", "dsh-focusing.analysis.json");
    const store = createSettingsStore({ file: nested });
    await store.save({ codexEnabled: true });
    assert.equal(statSync(nested).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "profile")).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(join(dir, "profile")), ["dsh-focusing.analysis.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent updates keep every patch and survive a restart", async () => {
  const { dir, file } = tempFile();
  try {
    const store = createSettingsStore({ file });
    await Promise.all([
      store.update({ codexEnabled: true }),
      store.update({ claudeEnabled: true }),
      store.update({ externalModel: "model-from-another-save" }),
    ]);
    for (const settings of [store.get(), createSettingsStore({ file }).get()]) {
      assert.equal(settings.codexEnabled, true);
      assert.equal(settings.claudeEnabled, true);
      assert.equal(settings.externalModel, "model-from-another-save");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed write rejects, leaves the previous settings in memory and removes its temporary file", async () => {
  const { dir, file } = tempFile();
  try {
    const failures = [];
    const store = createSettingsStore({ file, logger: (...args) => failures.push(args) });
    mkdirSync(file); // the destination is deliberately not a regular file
    await assert.rejects(store.save({ codexEnabled: true }));
    assert.equal(store.get().codexEnabled, false, "a failed save must not claim the new value in memory");
    assert.equal(failures.length, 1);
    assert.deepEqual(readdirSync(dir).filter(name => name.endsWith(".tmp")), []);
    rmSync(file, { recursive: true });
    await store.save({ codexEnabled: true });
    assert.equal(createSettingsStore({ file }).get().codexEnabled, true, "later saves recover");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a corrupt settings file is backed up before a save replaces it", async () => {
  const { dir, file } = tempFile();
  try {
    writeFileSync(file, "{ not json");
    const store = createSettingsStore({ file, logger: () => {} });
    await store.save({ codexEnabled: true });
    const backups = readdirSync(dir).filter(name => name.startsWith("dsh-focusing.analysis.json.corrupt"));
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(join(dir, backups[0]), "utf8"), "{ not json");
    assert.equal(createSettingsStore({ file }).get().codexEnabled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
