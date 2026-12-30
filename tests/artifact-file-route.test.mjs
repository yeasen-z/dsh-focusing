import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerContextRoutes, ROUTE_ARTIFACT_FILE } from "../lib/context-routes.mjs";

test("artifact file route serves only catalogued local files and opens them through desktopFiles", async () => {
  const dir = mkdtempSync(join(tmpdir(), "focusing-art-file-"));
  try {
    const htmlPath = join(dir, "demo.html");
    const secretPath = join(dir, "secret.txt");
    writeFileSync(htmlPath, "<h1>delivered page</h1>");
    writeFileSync(secretPath, "private data");
    const revision = "dev:ino:100:1798430000000000000:0";

    // Seed the durable summary index so the catalog lists htmlPath without reading logs.
    writeFileSync(join(dir, "records-index.json"), JSON.stringify({
      version: 2,
      entries: {
        "s-art": {
          key: `p:${revision}`,
          summary: {
            id: "s-art", source: "dsh", title: "Demo", cwd: dir, project: "app", personal: true,
            paths: [{ path: htmlPath, at: 100, delivered: true, created: false, description: "page" }],
          },
        },
      },
    }));

    const opened = [];
    const routes = new Map();
    const child = {
      get: name => {
        if (name === "desktopFiles") return { open: async req => { opened.push(req); } };
        if (name === "sessionPersistence") return { list: async () => [{ header: { id: "s-art", cwd: dir, createdAt: 100 }, revision }] };
        if (name === "sessions") return { list: () => [] };
        return undefined;
      },
      effect: fn => fn(),
      connection: { fetch: { register: r => { routes.set(r.path, r); return () => {}; } } },
    };
    registerContextRoutes(child, {
      settingsStore: { get: () => ({}) },
      digestFile: join(dir, "d.json"),
      activityFile: join(dir, "activity-index.json"),
      codexChats: async () => [], claudeChats: async () => [],
    });
    const fileRoute = routes.get(ROUTE_ARTIFACT_FILE);
    assert.ok(fileRoute, "artifact file route is registered");

    const okRes = await fileRoute.fetch(new Request(`http://x${ROUTE_ARTIFACT_FILE}?path=${encodeURIComponent(htmlPath)}`));
    assert.equal(okRes.status, 200);
    assert.match(okRes.headers.get("content-type"), /^text\/html/);
    assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(await okRes.text(), "<h1>delivered page</h1>");

    const denied = await fileRoute.fetch(new Request(`http://x${ROUTE_ARTIFACT_FILE}?path=${encodeURIComponent(secretPath)}`));
    assert.equal(denied.status, 404, "an existing on-disk file outside the catalog is refused");

    const openRes = await fileRoute.fetch(new Request(`http://x${ROUTE_ARTIFACT_FILE}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "open", path: htmlPath }),
    }));
    assert.equal(openRes.status, 200);
    assert.deepEqual(opened, [{ path: htmlPath, action: "open" }]);

    const badMethod = await fileRoute.fetch(new Request(`http://x${ROUTE_ARTIFACT_FILE}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "delete", path: htmlPath }),
    }));
    assert.equal(badMethod.status, 400);
    assert.equal(opened.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("artifact file route previews zip entries, lists real apps and validates explicit open targets", async () => {
  const { deflateRawSync } = await import("node:zlib");
  const dir = mkdtempSync(join(tmpdir(), "focusing-art-actions-"));
  try {
    // Build a small zip fixture with one text file.
    const name = Buffer.from("readme.md", "utf8"), raw = Buffer.from("# inside zip\nhello zip", "utf8");
    const comp = deflateRawSync(raw);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(name.length, 26);
    const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(8, 10); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(raw.length, 24); cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(0, 42);
    const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(cd.length + name.length, 12); eocd.writeUInt32LE(lh.length + name.length + comp.length, 16);
    const zipPath = join(dir, "bundle.zip");
    writeFileSync(zipPath, Buffer.concat([lh, name, comp, cd, name, eocd]));
    const secretZip = join(dir, "secret.zip"); writeFileSync(secretZip, "not allowed");
    const revision = "dev:ino:200:1798430000000000000:0";

    writeFileSync(join(dir, "records-index.json"), JSON.stringify({
      version: 2,
      entries: {
        "s-zip": { key: `p:${revision}`, summary: { id: "s-zip", source: "dsh", title: "Bundle", cwd: dir, project: "app", personal: true, paths: [{ path: zipPath, at: 100, delivered: true, created: false, description: "pkg" }] } },
      },
    }));

    const opened = [];
    const routes = new Map();
    const handlers = [{ id: "com.apple.archiveutility", name: "归档实用工具", default: true, icon: null }, { id: "com.google.Chrome", name: "Google Chrome", default: false, icon: null }];
    const child = {
      get: name => {
        if (name === "desktopFiles") return {
          open: async (req, signal) => { opened.push(req); },
          applications: async () => handlers,
        };
        if (name === "sessionPersistence") return { list: async () => [{ header: { id: "s-zip", cwd: dir, createdAt: 100 }, revision }] };
        if (name === "sessions") return { list: () => [] };
        return undefined;
      },
      effect: fn => fn(),
      connection: { fetch: { register: r => { routes.set(r.path, r); return () => {}; } } },
    };
    registerContextRoutes(child, { settingsStore: { get: () => ({}) }, digestFile: join(dir, "d.json"), activityFile: join(dir, "activity-index.json"), codexChats: async () => [], claudeChats: async () => [] });
    const route = routes.get(ROUTE_ARTIFACT_FILE);
    const post = async body => { const res = await route.fetch(new Request(`http://x${ROUTE_ARTIFACT_FILE}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })); return { status: res.status, body: await res.json() }; };

    const arch = await post({ action: "archive", path: zipPath });
    assert.equal(arch.body.ok, true); assert.equal(arch.body.kind, "zip"); assert.equal(arch.body.totalFiles, 1);
    const entry = await post({ action: "archive-entry", path: zipPath, entry: "readme.md" });
    assert.equal(entry.body.ok, true); assert.equal(entry.body.text, "# inside zip\nhello zip");

    const dl = await route.fetch(new Request(`http://x${ROUTE_ARTIFACT_FILE}?path=${encodeURIComponent(zipPath)}&download=1`));
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get("content-disposition"), /^attachment/);

    const apps = await post({ action: "applications", path: zipPath });
    assert.equal(apps.body.applications.length, 2);

    const openApp = await post({ action: "open", path: zipPath, application: "com.google.Chrome" });
    assert.equal(openApp.status, 200);
    assert.deepEqual(opened[0], { path: zipPath, application: "com.google.Chrome" });

    const badApp = await post({ action: "open", path: zipPath, application: "com.evil.app" });
    assert.equal(badApp.status, 400);

    const outside = await post({ action: "archive", path: secretZip });
    assert.equal(outside.status, 404, "uncatalogued zip files cannot be inspected");
    assert.equal(opened.length, 1, "no unverified app was opened");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
