// Mirror-aware artifact locations.
//
// `dsh-remote` sessions run with a local mirror directory as their cwd
// (typically `~/.dsh/remote-workspaces/<host-key>/<dir>`), while the actual
// project lives on an SSH host. Each mirror root records a
// `.dsh-remote-meta.json` file ({ host, port, username, remotePath }).
//
// Given a recorded path we produce:
//   local           - a normal path on this computer
//   mirror          - inside a remote workspace's local mirror that IS on disk
//   remote          - inside a mirror's mapping whose local copy has NOT synced;
//                     the real file may still be alive on the remote host
// Only genuinely missing LOCAL files are reported as deleted/moved.

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const META_NAME = ".dsh-remote-meta.json";

/**
 * Discover local mirror roots and their remote mapping metadata.
 * `remoteWorkspacesDir` defaults to `~/.dsh/remote-workspaces`.
 */
export function listMirrorRoots(remoteWorkspacesDir = path.join(homedir(), ".dsh", "remote-workspaces")) {
  const roots = [];
  let hostDirs = [];
  try { hostDirs = readdirSync(remoteWorkspacesDir, { withFileTypes: true }); } catch { return roots; }
  const inspect = dir => {
    const metaPath = path.join(dir, META_NAME);
    try {
      if (!existsSync(metaPath)) return;
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      if (!meta || typeof meta.remotePath !== "string" || !meta.remotePath.trim()) return;
      roots.push({
        dir: path.resolve(dir),
        remotePath: meta.remotePath.trim(),
        host: typeof meta.host === "string" ? meta.host : "",
        username: typeof meta.username === "string" ? meta.username : "",
        port: meta.port ?? null,
      });
    } catch { /* unreadable or partial metadata is skipped */ }
  };
  for (const hostEntry of hostDirs) {
    if (!hostEntry.isDirectory()) continue;
    const hostDir = path.join(remoteWorkspacesDir, hostEntry.name);
    inspect(hostDir);
    let subDirs = [];
    try { subDirs = readdirSync(hostDir, { withFileTypes: true }); } catch { continue; }
    for (const sub of subDirs) if (sub.isDirectory()) inspect(path.join(hostDir, sub.name));
  }
  // Longest path first so nested checkouts pick their own mirror root.
  roots.sort((a, b) => b.dir.length - a.dir.length);
  return roots;
}

/** Longest mirror root containing `absPath`, or undefined. */
export function findMirrorRoot(absPath, roots) {
  const target = path.resolve(String(absPath || ""));
  for (const root of roots) {
    const base = root.dir;
    if (target === base || target.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`)) return root;
  }
  return undefined;
}

/**
 * Describe where a resolved absolute path lives.
 * `exists(abs)` is an async existence check for local files.
 */
export async function describeLocation(absPath, { mirrors = [], exists }) {
  const abs = path.resolve(String(absPath || ""));
  const localPresent = await exists(abs);
  const mirror = findMirrorRoot(abs, mirrors);
  if (!mirror) {
    return {
      location: "local",
      localAvailable: localPresent,
      mirrorPath: abs,
      path: abs,
      missingLocally: !localPresent,
    };
  }
  const rel = path.relative(mirror.dir, abs).split(path.sep).join("/");
  const remoteBase = mirror.remotePath.replace(/\/+$/, "");
  const remotePath = rel ? `${remoteBase}/${rel}` : (remoteBase || "/");
  const hostLabel = mirror.host || "remote";
  return {
    location: localPresent ? "mirror" : "remote",
    localAvailable: localPresent,
    mirrorPath: abs,
    path: localPresent ? abs : remotePath,
    remotePath,
    remoteHost: mirror.host,
    remoteUser: mirror.username || "",
    remoteLabel: `${mirror.username ? `${mirror.username}@` : ""}${hostLabel}:${remotePath}`,
    missingLocally: false,
  };
}
