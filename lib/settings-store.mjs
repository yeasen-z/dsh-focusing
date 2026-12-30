/**
 * Storage for analysis settings.
 *
 * Kept in the plugin's own file under the profile directory when a writable
 * home is available, otherwise in memory. The API key never appears in any
 * response body, so a crash log or transcript export cannot leak it.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";

import { DEFAULT_SETTINGS, mergeSettings, normalizeSettings, publicSettings } from "./settings.mjs";

export function createSettingsStore({ file, logger } = {}) {
  let current = normalizeSettings(DEFAULT_SETTINGS);
  let corrupt = false;
  let queue = Promise.resolve();

  // The file is small, so it is read once, synchronously, when the store is made.
  // Reads never see the defaults while a load is still pending: a request that
  // arrives first would otherwise act on settings the user already saved.
  if (file) {
    try {
      current = normalizeSettings({ ...DEFAULT_SETTINGS, ...JSON.parse(readFileSync(file, "utf8")) });
    } catch (error) {
      if (error?.code !== "ENOENT") {
        corrupt = true;
        logger?.("focusing: could not read analysis settings", error);
      }
    }
  }

  async function load() {
    // The synchronous read above is the load; subsequent callers share it.
    return current;
  }

  // Writes run one at a time. `update()` merges inside the queue, so a patch
  // can never be based on settings that a queued write has not yet committed.
  function serial(work) {
    const pending = queue.then(work);
    queue = pending.catch(() => {});
    return pending;
  }

  async function preserveCorrupt() {
    if (!corrupt || !file) return;
    const backup = `${file}.corrupt.${Date.now()}.${randomUUID().slice(0, 8)}`;
    try {
      await fs.copyFile(file, backup);
      await fs.chmod(backup, 0o600).catch(() => {});
      corrupt = false;
    } catch (error) {
      if (error?.code === "ENOENT") {
        corrupt = false;
        return;
      }
      throw error;
    }
  }

  async function writeAtomic(next) {
    if (!file) return;
    const temporary = `${file}.${randomUUID()}.tmp`;
    let handle;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      // A corrupt file must be preserved before a successful save replaces it.
      await preserveCorrupt();
      handle = await fs.open(temporary, "wx", 0o600);
      await handle.writeFile(JSON.stringify(next, null, 2), "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temporary, file);
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      await fs.unlink(temporary).catch(() => {});
      logger?.("focusing: could not write analysis settings", error);
      throw error;
    }
  }

  function save(next) {
    const normalized = normalizeSettings(next);
    return serial(async () => {
      await writeAtomic(normalized);
      // Only publish the new value after it is durably on disk.
      current = normalized;
      return current;
    });
  }

  return {
    load,
    save,
    get() {
      return current;
    },
    /** Apply a submitted patch; an empty apiKey keeps the stored one. */
    update(patch) {
      return serial(async () => {
        const next = normalizeSettings(mergeSettings(current, patch));
        await writeAtomic(next);
        current = next;
        return current;
      });
    },
    view() {
      return publicSettings(current);
    },
  };
}
