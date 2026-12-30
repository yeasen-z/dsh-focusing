// Central catalog of artifacts (HTML, SVG, PDF, images, sheets, docs, …).
//
// Sources of truth are the sessions themselves: DSH's durable
// `deliverables/presented` events (written by the `present` tool) and file
// paths written through edit/write tool calls that look like deliverables.
// Nothing is copied. Absolute paths are derived once, and every listing checks
// the filesystem so files that were deleted or moved disappear from the view.

import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isPersonal } from "./context-records.mjs";
import { listMirrorRoots, describeLocation } from "./artifact-mirror.mjs";

import { ARTIFACT_EXTENSIONS, artifactExtension, artifactKind, isArtifactExtension } from "./artifact-facts.mjs";
export { ARTIFACT_EXTENSIONS, artifactExtension, artifactKind, isArtifactExtension };

const MAX_ARTIFACTS = 500;

/** True for paths inside the OS temp area (/tmp, /private/tmp, /var/tmp, $TMPDIR). */
export function isTempArtifactPath(absPath, tmpDir = process.env.TMPDIR) {
  const value = String(absPath || '');
  if (!value.startsWith('/')) return false;
  const norm = path.posix.normalize(value);
  const roots = ['/tmp', '/private/tmp', '/var/tmp'];
  if (tmpDir && tmpDir.startsWith('/')) roots.push(path.posix.normalize(tmpDir));
  for (const root of roots) if (norm === root || norm.startsWith(`${root}/`)) return true;
  return /^\/var\/folders\/[^/]+\/[^/]+\/T(\/|$)/.test(norm);
}
const MAX_DESCRIPTION = 300;

/** Absolute path for a recorded path; relative paths resolve against the session cwd. */
export function resolveArtifactPath(raw, cwd) {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value) return null;
  if (value.startsWith("~/")) value = path.join(homedir(), value.slice(2));
  if (!path.isAbsolute(value)) {
    const base = typeof cwd === "string" ? cwd.trim() : "";
    if (!base) return null;
    value = path.resolve(base, value);
  }
  return path.normalize(value);
}

async function defaultExists(file) {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/**
 * Create an artifact lister bound to a context source.
 * `exists` is injectable for tests; production checks the real filesystem.
 */
export function createArtifactCatalog({ source, exists = defaultExists, max = MAX_ARTIFACTS, listMirrors = listMirrorRoots } = {}) {
  if (!source?.records) throw new Error("Artifact catalog needs a context source");
  let mirrorsMemo = null, mirrorsAt = 0;
  const mirrors = () => {
    if (mirrorsMemo && Date.now() - mirrorsAt < 15000) return mirrorsMemo;
    try { mirrorsMemo = listMirrors() || []; } catch { mirrorsMemo = []; }
    mirrorsAt = Date.now();
    return mirrorsMemo;
  };

  return async function listArtifacts({ signal } = {}) {
    // Prefer compact facts kept in the durable summaries: reading every
    // transcript to rebuild the list took tens of seconds.
    const rows = typeof source.artifacts === "function" ? await source.artifacts({ signal }) : null;
    const records = rows ? null : await source.records({ since: 0, signal });
    signal?.throwIfAborted?.();
    const byPath = new Map();

    const touch = (raw, info) => {
      const absolute = resolveArtifactPath(raw, info.cwd);
      if (!absolute) return;
      let entry = byPath.get(absolute);
      if (!entry) {
        entry = {
          path: absolute,
          name: path.basename(absolute),
          ext: artifactExtension(absolute),
          kind: artifactKind(absolute),
          delivered: false,
          created: false,
          description: "",
          source: info.source,
          sessionId: info.sessionId,
          sessionTitle: info.sessionTitle,
          project: info.project ?? "",
          cwd: info.cwd ?? "",
          firstAt: info.at ?? null,
          lastAt: info.at ?? null,
          occurrences: 0,
        };
        byPath.set(absolute, entry);
      }
      entry.occurrences += 1;
      if (info.delivered) entry.delivered = true;
      if (info.created) entry.created = true;
      const previousLast = entry.lastAt;
      if (info.at != null) {
        if (entry.firstAt == null || info.at < entry.firstAt) entry.firstAt = info.at;
        if (entry.lastAt == null || info.at > entry.lastAt) entry.lastAt = info.at;
      }
      const latest = info.at != null && (previousLast == null || info.at >= previousLast);
      if (latest) {
        entry.source = info.source;
        entry.sessionId = info.sessionId;
        entry.sessionTitle = info.sessionTitle;
        entry.project = info.project ?? "";
        entry.cwd = info.cwd ?? "";
      }
      if (info.description && (latest || !entry.description)) {
        entry.description = info.description.slice(0, MAX_DESCRIPTION);
      }
    };

    if (rows) {
      for (const row of rows) {
        if (row.personal === false) continue;
        const base = {
          cwd: row.cwd || "",
          source: row.source ?? "dsh",
          sessionId: row.id,
          sessionTitle: row.title || "",
          project: row.project || "",
        };
        for (const fact of row.paths ?? []) {
          if (!fact || typeof fact.path !== "string" || !fact.path.trim()) continue;
          touch(fact.path, {
            ...base,
            delivered: fact.delivered === true,
            created: fact.created === true,
            description: fact.description || "",
            at: Number.isFinite(fact.at) ? fact.at : null,
          });
        }
      }
    } else for (const record of records ?? []) {
      if (!isPersonal(record)) continue;
      const base = {
        cwd: record.cwd || "",
        source: record.source ?? "dsh",
        sessionId: record.id,
        sessionTitle: record.title || record.fallbackTitle || "",
        project: record.project || "",
      };
      for (const delivery of record.deliverables ?? []) {
        touch(delivery.path, {
          ...base,
          delivered: true,
          description: delivery.description || "",
          at: Number.isFinite(delivery.time) ? delivery.time : null,
        });
      }
      for (const turn of record.turns ?? []) {
        const at = Number.isFinite(turn.start) ? turn.start
          : Number.isFinite(turn.requests?.[0]?.time) ? turn.requests[0].time : null;
        for (const file of turn.files ?? []) {
          if (!isArtifactExtension(file)) continue;
          touch(file, { ...base, created: true, at });
        }
      }
    }

    const mirrorRoots = mirrors();
    const safeExists = async file => {
      try { return (await exists(file)) === true; } catch { return false; }
    };
    // Classify each candidate by where it actually lives. A remote file that
    // has not synced to its local mirror is NOT deleted: it stays listed with
    // its remote path and a location tag instead of being hidden.
    const placed = await Promise.all([...byPath.values()].map(async entry => {
      const loc = await describeLocation(entry.path, { mirrors: mirrorRoots, exists: safeExists });
      const temp = isTempArtifactPath(entry.path);
      if (loc.location === "local" && !loc.localAvailable) {
        // A vanished temp file is normal OS cleanup, not a lost deliverable.
        return temp ? { ...entry, isTemp: true, tempGone: true } : null;
      }
      const displayPath = loc.location === "remote" ? loc.remotePath : loc.path;
      let size = null;
      if (loc.localAvailable && exists === defaultExists) {
        try { const info = await stat(entry.path); if (info.isFile()) size = info.size; } catch { size = null; }
      }
      return {
        ...entry,
        ...loc,
        size,
        isTemp: temp,
        path: displayPath,
        name: path.basename(displayPath || entry.name),
      };
    }));
    const hidden = placed.filter(item => item === null).length;
    const existing = placed.filter(item => item && !item.tempGone);
    const tempCount = existing.filter(item => item.isTemp).length;
    const remoteUnsynced = existing.filter(item => item.location === "remote").length;
    existing.sort((a, b) => (b.lastAt ?? -Infinity) - (a.lastAt ?? -Infinity) || a.path.localeCompare(b.path));
    return {
      artifacts: existing.slice(0, max),
      hidden,
      tempCount,
      remoteUnsynced,
      total: existing.length,
      truncated: existing.length > max,
      warnings: (source.errors?.() ?? []).slice(0, 10),
    };
  };
}
