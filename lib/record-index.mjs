// Record index: list every session the Host knows (live and stored), fold each
// into a context record once, and reuse the fold until the session changes.
//
// Change detection:
//   live    -> the in-memory event count (`session.seq`)
//   stored  -> the persistence revision (a stat-derived token)
// A stored revision also tells us when the file was last written, which lets a
// "this week" request skip months-old sessions without decompressing them.

import { foldRecord, summarizeRecord } from "./context-records.mjs";
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { storedRow } from "./roster.mjs";

const READ_CONCURRENCY = 4;

/**
 * mtime (ms) encoded in a persistence revision. Older stores used
 * "dev:ino:size:mtimeNs:ctimeNs". DSH 0.4 prefixes the same tuple with a
 * backend marker, for example "p:dev:ino:size:mtimeNs:ctimeNs". Reading the
 * second-to-last numeric field supports both forms without depending on the
 * marker text.
 */
export function revisionMtime(revision) {
  const parts = String(revision ?? "").split(":");
  if (parts.length < 5) return undefined;
  const ns = parts.at(-2);
  if (!/^\d{13,}$/.test(ns)) return undefined;
  return Number(BigInt(ns) / 1000000n);
}

/**
 * A stored log whose writer stopped mid-turn has no closing event. The query
 * service appends synthetic "interrupted" closers before folding; a direct
 * handle read does not, so close the same turns here without inventing calls.
 */
function closeOpenTurns(events) {
  if (!Array.isArray(events) || !events.length) return events;
  const open = new Set();
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (event.type === "turn/start") open.add(event.data?.turn);
    else if (event.type === "turn/end") open.delete(event.data?.turn);
  }
  if (!open.size) return events;
  const time = Number.isFinite(events.at(-1)?.time) ? events.at(-1).time : Date.now();
  return [...events, ...[...open].map(turn => ({
    type: "turn/end", time, data: { turn, reason: { kind: "interrupted" } },
  }))];
}

async function limited(items, limit, task) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = await task(items[i], i); } catch (error) { out[i] = { error }; }
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * @param {() => {sessions?:any, persistence?:any, query?:any, titles?:any}} services
 */
export function createRecordIndex(services, { activityFile, summaryFile, logger } = {}) {
  const cache = new Map(); // id -> { key, record }
  // Concurrent page requests (the calendar and the records list mount together)
  // must not list the catalogue or fold the same log twice.
  let listing = null;
  const folding = new Map(); // "<id>\u0000<key>" -> Promise<record>
  // Recently folded full records, so opening a row's detail does not re-read it.
  const recent = new Map();
  function remember(entry, record) {
    recent.delete(entry.id);
    recent.set(entry.id, { key: entry.key, record });
    if (recent.size > 8) recent.delete(recent.keys().next().value);
  }
  let lastErrors = [];
  let activityCache;
  const activityRecord = record => ({
    id: record.id,
    depth: record.depth,
    origin: record.origin,
    turns: (record.turns ?? []).map(turn => ({
      start: turn.start ?? null,
      end: turn.end ?? null,
      calls: turn.calls ?? 0,
      failed: turn.failed ?? 0,
      requests: (turn.requests ?? []).map(request => ({ time: request.time ?? null })),
    })),
  });
  function loadActivity() {
    if (activityCache) return activityCache;
    try {
      const data = JSON.parse(readFileSync(activityFile, "utf8"));
      activityCache = data.version === 1 && data.entries && typeof data.entries === "object" ? data.entries : {};
    } catch { activityCache = {}; }
    return activityCache;
  }
  // The list row the records page shows, kept in its own file: the calendar
  // cache stays free of conversation text, and this one is rebuilt only for
  // sessions whose file changed.
  let summaryCache;
  // Default next to the activity cache, so a caller that only knows about one
  // file still gets the durable list rows.
  const summariesFile = summaryFile ?? (activityFile ? activityFile.replace(/\.json$/, ".records.json") : undefined);
  function loadSummaries() {
    if (summaryCache) return summaryCache;
    try {
      const data = JSON.parse(readFileSync(summariesFile, "utf8"));
      // Version 2 stores canonical tags and searches every folded request/reply.
      summaryCache = data.version === 2 && data.entries && typeof data.entries === "object" ? data.entries : {};
    } catch { summaryCache = {}; }
    return summaryCache;
  }
  function saveSummaries() {
    if (!summariesFile) return;
    try {
      mkdirSync(dirname(summariesFile), { recursive: true });
      const temporary = `${summariesFile}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ version: 2, entries: summaryCache }));
      renameSync(temporary, summariesFile);
    } catch (error) { logger?.("focusing: could not save record summaries", error); }
  }

  function saveActivity() {
    if (!activityFile) return;
    try {
      mkdirSync(dirname(activityFile), { recursive: true });
      const temporary = `${activityFile}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ version: 1, entries: activityCache }));
      renameSync(temporary, activityFile);
    } catch (error) { logger?.("focusing: could not save activity index", error); }
  }

  /** Every known session as { id, header, key, mtime, live }. */
  async function buildCatalog() {
    const { sessions, persistence, query } = services();
    const byId = new Map();
    if (persistence?.list) {
      try {
        for (const snap of await persistence.list()) {
          if (!snap?.header?.id) continue;
          byId.set(snap.header.id, {
            id: snap.header.id, header: snap.header, key: `p:${snap.revision ?? ""}`,
            mtime: revisionMtime(snap.revision), live: false,
          });
        }
      } catch (error) {
        lastErrors.push(String(error?.message ?? error));
      }
    } else if (query?.listSessions) {
      try {
        for (const rec of await query.listSessions()) {
          byId.set(rec.header.id, { id: rec.header.id, header: rec.header, key: `q:${rec.header.createdAt}`, mtime: undefined, live: false });
        }
      } catch (error) {
        lastErrors.push(String(error?.message ?? error));
      }
    }
    for (const live of sessions?.list?.() ?? []) {
      byId.set(live.id, { id: live.id, header: live.header ?? byId.get(live.id)?.header ?? {}, key: `l:${live.seq}`, mtime: Date.now(), live: true, session: live });
    }
    return [...byId.values()];
  }
  async function catalog(signal) {
    if (!listing) listing = buildCatalog().finally(() => { listing = null; });
    const entries = await listing;
    signal?.throwIfAborted?.();
    return entries;
  }

  async function readEvents(entry) {
    if (entry.session) return entry.session.snapshotEvents(0, Number(entry.session.seq));
    const { query, persistence } = services();
    // Read the stored log directly. The query service would list every session,
    // re-validate the whole log and clone every event before returning it, none
    // of which a fold needs.
    if (typeof persistence?.open === "function") {
      let handle;
      try {
        handle = await persistence.open(entry.id, "read");
        const read = await handle.read(0);
        return closeOpenTurns(read.events);
      } finally {
        try { await handle?.close?.(); } catch { /* closing a read handle cannot fail the record */ }
      }
    }
    if (!query?.readSession) throw new Error("session query service unavailable");
    const snapshot = await query.readSession(entry.id);
    return snapshot.events;
  }

  /**
   * Fold one session for a known revision, sharing work with any concurrent
   * request for the same revision instead of decompressing the log twice.
   */
  function foldEntry(entry) {
    const slot = `${entry.id}\u0000${entry.key}`;
    const pending = folding.get(slot);
    if (pending) return pending;
    const work = (async () => {
      const hit = cache.get(entry.id);
      if (hit?.key === entry.key) return hit.record;
      const near = recent.get(entry.id);
      if (near?.key === entry.key) return near.record;
      return foldRecord(await readEvents(entry), { ...entry.header, id: entry.id });
    })();
    folding.set(slot, work);
    const release = () => { if (folding.get(slot) === work) folding.delete(slot); };
    work.then(release, release);
    return work;
  }

  /**
   * Records touched at or after `since` (ms). Sessions whose storage was last
   * written before `since` are skipped without reading.
   */
  async function records({ since = 0, signal } = {}) {
    lastErrors = [];
    const entries = await catalog(signal);
    const wanted = entries.filter(e => e.mtime === undefined || e.mtime >= since || (e.header.createdAt ?? 0) >= since);
    const results = await limited(wanted, READ_CONCURRENCY, async (entry) => {
      signal?.throwIfAborted?.();
      const obtained = await foldEntry(entry);
      obtained.live = entry.live;
      cache.set(entry.id, { key: entry.key, record: obtained });
      remember(entry, obtained);
      return obtained;
    });
    const out = [];
    for (const r of results) {
      if (r?.error) lastErrors.push(String(r.error?.message ?? r.error).slice(0, 200));
      else if (r) out.push(r);
    }
    return out;
  }

  async function activityRecords({ since = 0, signal } = {}) {
    lastErrors = [];
    const entries = await catalog(signal);
    const saved = loadActivity();
    const summaries = loadSummaries();
    let dirty = false;
    let dirtySummary = false;
    const wanted = entries.filter(e => e.mtime === undefined || e.mtime >= since || (e.header.createdAt ?? 0) >= since);
    const results = await limited(wanted, READ_CONCURRENCY, async entry => {
      signal?.throwIfAborted?.();
      const hit = saved[entry.id];
      const cachedSummary = summaries[entry.id];
      const summaryFresh = !summariesFile || (cachedSummary?.key === entry.key
        && (cachedSummary.summary === null || cachedSummary.summary?.id === entry.id));
      if (hit?.key === entry.key && hit.record?.id === entry.id && Array.isArray(hit.record.turns) && summaryFresh) return hit.record;
      let record;
      try {
        record = await foldEntry(entry);
      } catch (error) {
        // A read failure must not turn a known session into "no work this
        // week". Keep the last durable activity for it, leave its old key
        // untouched so the next request retries, and report the failure.
        const stale = saved[entry.id]?.record;
        if (!stale?.id || stale.id !== entry.id || !Array.isArray(stale.turns)) throw error;
        lastErrors.push(String(error?.message ?? error).slice(0, 200));
        return stale;
      }
      saved[entry.id] = { key: entry.key, record: activityRecord(record) };
      // A session with nothing to list stores null, so it is not refolded on
      // every visit just because it has no row.
      summaries[entry.id] = { key: entry.key, summary: summarizeRecord(record) ?? null };
      // A live session's seq changes on every event. Persisting it would rewrite
      // the whole (several MB) index on every page visit; keep it in memory only.
      if (!entry.live) { dirty = true; dirtySummary = true; }
      remember(entry, record);
      return saved[entry.id].record;
    });
    const current = new Set(entries.map(e => e.id));
    for (const id of Object.keys(saved)) if (!current.has(id)) { delete saved[id]; dirty = true; }
    for (const id of Object.keys(summaries)) if (!current.has(id)) { delete summaries[id]; dirtySummary = true; }
    if (dirty) saveActivity();
    if (dirtySummary) saveSummaries();
    const out = [];
    for (const result of results) {
      if (result?.error) lastErrors.push(String(result.error?.message ?? result.error).slice(0, 200));
      else if (result) out.push(result);
    }
    return out;
  }

  /**
   * Compact artifact facts for every personal session, drawn from the durable
   * summaries. Summaries written before these fields existed are refolded once.
   */
  async function artifacts({ signal } = {}) {
    lastErrors = [];
    const entries = await catalog(signal);
    const summaries = loadSummaries();
    const stale = [];
    for (const entry of entries) {
      const cached = summaries[entry.id];
      const summary = cached?.summary;
      const fresh = cached?.key === entry.key && summary
        && Array.isArray(summary.paths) && typeof summary.personal === "boolean";
      if (!fresh) stale.push(entry);
    }
    if (stale.length) {
      let dirty = false;
      await limited(stale, READ_CONCURRENCY, async entry => {
        signal?.throwIfAborted?.();
        try {
          const record = await foldEntry(entry);
          summaries[entry.id] = { key: entry.key, summary: summarizeRecord(record) ?? null };
          if (!entry.live) dirty = true;
          remember(entry, record);
        } catch (error) {
          lastErrors.push(String(error?.message ?? error).slice(0, 200));
        }
      });
      if (dirty) saveSummaries();
    }
    const rows = [];
    for (const entry of entries) {
      const summary = summaries[entry.id]?.summary;
      if (!summary || summary.personal === false) continue;
      rows.push({
        id: entry.id,
        source: "dsh",
        title: summary.title || entry.header?.title || entry.id,
        cwd: summary.cwd || entry.header?.cwd || "",
        project: summary.project || "",
        personal: true,
        paths: Array.isArray(summary.paths) ? summary.paths : [],
      });
    }
    return rows;
  }

  return {
    records,
    activityRecords,
    artifacts,
    /** Lightweight source picker: use headers and cached titles, not full logs. */
    async catalog(signal) {
      const summaries = loadSummaries();
      const { controller } = services();
      if (controller?.list) {
        try {
          const page = await controller.list({}, signal ?? new AbortController().signal);
          if (!Array.isArray(page?.items)) throw new Error('Invalid session catalog');
          return page.items.map(storedRow).filter(row => row && !row.child).map(row => ({
            id: row.id, source: 'dsh', title: row.title || summaries[row.id]?.summary?.title || row.id,
            cwd: row.cwd, createdAt: row.createdAt, updatedAt: row.updatedAt,
          }));
        } catch (error) {
          signal?.throwIfAborted();
          lastErrors.push(`Session titles unavailable: ${String(error?.message ?? error)}`);
        }
      }
      return (await catalog(signal)).filter(({ header }) => !header.parentSession && header.origin !== 'subagent' && !(header.delegationDepth > 0)).map(({ id, header, mtime }) => ({
        id, source: 'dsh', title: summaries[id]?.summary?.title || header.title || id,
        cwd: header.cwd || '', origin: header.origin, depth: header.depth ?? 0,
        createdAt: header.createdAt ?? null, updatedAt: mtime ?? header.createdAt ?? null,
      }));
    },
    /** [{ id, turns, summary }] for the records list, no transcript reads. */
    async timelines(options = {}) {
      const list = await activityRecords(options);
      const summaries = loadSummaries();
      return list.map(entry => ({ ...entry, summary: summaries[entry.id]?.summary })).filter(entry => entry.summary);
    },
    async events(id) {
      const entry = (await catalog()).find(e => e.id === id);
      if (!entry) return undefined;
      return { header: entry.header, events: await readEvents(entry) };
    },
    async eventsReader(signal) {
      const entries = new Map((await catalog(signal)).map(entry => [entry.id, entry]));
      return async id => {
        signal?.throwIfAborted();
        const entry = entries.get(id);
        return entry ? { header: entry.header, events: await readEvents(entry) } : undefined;
      };
    },
    errors: () => lastErrors.slice(0, 5),
    cached: id => cache.get(id)?.record,
    async record(id) {
      const entries = await catalog();
      const entry = entries.find(e => e.id === id);
      if (!entry) return undefined;
      const recomputed = await foldEntry(entry);
      recomputed.live = entry.live;
      cache.set(id, { key: entry.key, record: recomputed });
      remember(entry, recomputed);
      return recomputed;
    },
  };
}
