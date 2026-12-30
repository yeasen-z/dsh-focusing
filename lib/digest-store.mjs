// Saved digests, so a result survives reloads and restarts. One JSON file in
// the profile directory; newest first; bounded. Frozen source snapshots live
// beside it in `<file>.snapshots/`: deleting or evicting a report reclaims its
// snapshot files, startup removes orphans, and a byte quota evicts the oldest
// snapshot-bearing reports while keeping the newest one.

import fs from "node:fs/promises";
import path from "node:path";

const LIMIT = 60;
export const DIGEST_SNAPSHOT_QUOTA_BYTES = 512 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function snapshotIdsOf(digest) {
  const ids = new Set();
  for (const ref of Array.isArray(digest?.snapshots) ? digest.snapshots : []) {
    const id = typeof ref === "string" ? ref : ref?.id;
    if (typeof id === "string" && UUID.test(id)) ids.add(id);
  }
  return ids;
}

function referencedSnapshots(items) {
  const ids = new Set();
  for (const digest of items) for (const id of snapshotIdsOf(digest)) ids.add(id);
  return ids;
}

export function createDigestStore({ file, logger, snapshotQuotaBytes = DIGEST_SNAPSHOT_QUOTA_BYTES } = {}) {
  let items = [];
  let loading;
  let writing = Promise.resolve();
  let mutations = Promise.resolve();
  const snapshotsDir = file ? `${file}.snapshots` : undefined;
  const log = (...args) => {
    if (typeof logger === "function") logger(...args);
    else logger?.warn?.(...args);
  };

  async function persist() {
    if (!file) return;
    const body = JSON.stringify({ version: 1, digests: items }, null, 1);
    writing = writing.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      await fs.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
      await fs.chmod(tmp, 0o600);
      await fs.rename(tmp, file);
    });
    return writing;
  }

  async function unlinkSnapshots(ids) {
    if (!snapshotsDir) return;
    for (const id of ids) {
      if (!UUID.test(id)) continue;
      try {
        await fs.unlink(path.join(snapshotsDir, `${id}.json`));
      } catch (error) {
        if (error?.code !== 'ENOENT') log('focusing: could not remove digest snapshot', error);
      }
    }
  }

  /** Reclaim snapshot files that no remaining report references. */
  async function reclaim(before, after) {
    const keep = referencedSnapshots(after);
    await unlinkSnapshots([...referencedSnapshots(before)].filter(id => !keep.has(id)));
  }

  async function snapshotSizes() {
    const sizes = new Map();
    if (!snapshotsDir) return sizes;
    let names;
    try {
      names = await fs.readdir(snapshotsDir);
    } catch (error) {
      if (error?.code !== 'ENOENT') log('focusing: could not scan digest snapshots', error);
      return sizes;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!UUID.test(id)) continue;
      try {
        sizes.set(id, (await fs.stat(path.join(snapshotsDir, name))).size);
      } catch (error) {
        if (error?.code !== 'ENOENT') log('focusing: could not stat digest snapshot', error);
      }
    }
    return sizes;
  }

  /**
   * Drop the oldest reports that own snapshot files until the referenced
   * snapshots fit the quota. The newest report (index 0) is always kept, so a
   * single oversized report can exceed the quota rather than lose its evidence.
   */
  async function trimToQuota(candidate) {
    if (!Number.isFinite(snapshotQuotaBytes) || snapshotQuotaBytes <= 0 || candidate.length < 2) return candidate;
    const sizes = await snapshotSizes();
    if (!sizes.size) return candidate;
    const bytesOf = list => {
      let total = 0;
      for (const id of referencedSnapshots(list)) total += sizes.get(id) ?? 0;
      return total;
    };
    const hasSnapshot = digest => [...snapshotIdsOf(digest)].some(id => sizes.has(id));
    let kept = candidate;
    let usage = bytesOf(kept);
    while (usage > snapshotQuotaBytes && kept.length > 1) {
      const index = kept.findLastIndex((digest, position) => position > 0 && hasSnapshot(digest));
      if (index < 0) break;
      kept = kept.filter((_, position) => position !== index);
      usage = bytesOf(kept);
    }
    return kept;
  }

  async function pruneOrphans() {
    if (!snapshotsDir) return;
    let names;
    try {
      names = await fs.readdir(snapshotsDir);
    } catch (error) {
      if (error?.code !== 'ENOENT') log('focusing: could not scan digest snapshots', error);
      return;
    }
    const referenced = referencedSnapshots(items);
    const orphans = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (UUID.test(id) && !referenced.has(id)) orphans.push(id);
    }
    await unlinkSnapshots(orphans);
  }

  async function load() {
    loading ??= (async () => {
      if (!file) return;
      try {
        const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
        if (Array.isArray(parsed?.digests)) items = parsed.digests.filter(d => d && typeof d.id === 'string');
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          log('focusing: could not read digests', error);
          throw error;
        }
      }
      await pruneOrphans();
      const trimmed = await trimToQuota(items);
      if (trimmed.length !== items.length) {
        const before = items;
        items = trimmed;
        await persist();
        await reclaim(before, items);
      }
    })();
    await loading;
    return items;
  }

  function serial(work) {
    const pending = mutations.then(async () => {
      await load();
      return work();
    });
    mutations = pending.catch(() => {});
    return pending;
  }

  return {
    load,
    async list() {
      await load();
      return items.map(d => ({
        id: d.id, request: d.request, title: d.result?.title || d.request, kind: d.kind,
        range: d.range, createdAt: d.createdAt, stats: d.stats, draft: !!d.draft,
        status: d.status === 'running' ? 'interrupted' : d.status,
        partial: !!d.partial, retryable: !!d.retryable || d.status === 'running',
      }));
    },
    async get(id) {
      await load();
      return items.find(d => d.id === id);
    },
    put(digest) {
      return serial(async () => {
        const before = items;
        let candidate = [digest, ...items.filter(d => d.id !== digest.id)].slice(0, LIMIT);
        candidate = await trimToQuota(candidate);
        items = candidate;
        await persist();
        await reclaim(before, items);
        return digest;
      });
    },
    remove(id) {
      return serial(async () => {
        const before = items;
        const removed = before.some(d => d.id === id);
        if (!removed) return false;
        items = before.filter(d => d.id !== id);
        await persist();
        await reclaim(before, items);
        return true;
      });
    },
  };
}
