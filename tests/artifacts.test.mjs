import test from "node:test";
import assert from "node:assert/strict";
import { foldRecord } from "../lib/context-records.mjs";
import { createArtifactCatalog, resolveArtifactPath, isArtifactExtension, artifactKind } from "../lib/artifacts.mjs";

const at = iso => Date.parse(iso);
const event = (type, time, data) => ({ type, time, data });
const user = (time, text) => event("user/message", time, { source: { kind: "user" }, content: [{ type: "text", text }] });
const start = (time, turn) => event("turn/start", time, { turn });
const end = (time, turn) => event("turn/end", time, { turn, reason: { kind: "completed" } });
const call = (time, turn, callId, name, args) => event("tool/call", time, { turn, callId, name, arguments: JSON.stringify(args) });
const delivered = (time, turn, files) => event("deliverables/presented", time, { turn, callId: "p", files });

function makeRecord(id, source, cwd, events, title = "") {
  const all = title ? [event("session/title", events[0]?.time ?? 0, { title }), ...events] : events;
  return foldRecord(all, { id, source, cwd });
}

test("artifact path helpers resolve relative paths and detect deliverable extensions", () => {
  assert.equal(resolveArtifactPath("reports/demo.html", "/w/app"), "/w/app/reports/demo.html");
  assert.equal(resolveArtifactPath("/tmp/demo.html", "/w/app"), "/tmp/demo.html");
  assert.equal(resolveArtifactPath("reports/demo.html", ""), null, "relative path without cwd is unusable");
  assert.equal(resolveArtifactPath("  ", "/w/app"), null);
  assert.equal(isArtifactExtension("x.HTML"), true);
  assert.equal(isArtifactExtension("src/app.js"), false);
  assert.equal(artifactKind("deck/slides.pdf"), "pdf");
  assert.equal(artifactKind("photo.webp"), "image");
  assert.equal(artifactKind("data.csv"), "sheet");
  assert.equal(artifactKind("notes.txt"), "file");
});

test("foldRecord captures DSH deliverables/presented events with turn and time", () => {
  const record = makeRecord("dsh:s1", "dsh", "/w/app", [
    user(at("2026-12-21T09:00:00Z"), "build a prototype"),
    start(at("2026-12-21T09:00:01Z"), 1),
    delivered(at("2026-12-21T09:00:05Z"), 1, [{ path: "/w/app/demo.html", description: "Interactive prototype" }, { path: "", description: "ignored" }, { path: 42 }]),
    end(at("2026-12-21T09:00:06Z"), 1),
  ], "Prototype");
  assert.deepEqual(record.deliverables, [{ path: "/w/app/demo.html", description: "Interactive prototype", time: at("2026-12-21T09:00:05Z"), turn: 1 }]);
});

test("artifact catalog collects delivered and created files, dedupes by path, hides deleted files and excludes subagents", async () => {
  const records = [
    makeRecord("dsh:s1", "dsh", "/w/app", [
      user(at("2026-12-21T09:00:00Z"), "build a prototype"),
      start(at("2026-12-21T09:00:01Z"), 1),
      call(at("2026-12-21T09:00:02Z"), 1, "c1", "write", { file_path: "/w/app/reports/out.html" }),
      call(at("2026-12-21T09:00:03Z"), 1, "c2", "write", { file_path: "/w/app/src/index.js" }),
      delivered(at("2026-12-21T09:00:05Z"), 1, [{ path: "/w/app/demo.html", description: "Interactive prototype" }]),
      end(at("2026-12-21T09:00:06Z"), 1),
    ], "Prototype"),
    makeRecord("codex:c1", "codex", "/w/other", [
      user(at("2026-12-22T10:00:00Z"), "make a chart"),
      start(at("2026-12-22T10:00:01Z"), 1),
      delivered(at("2026-12-22T10:00:05Z"), 1, [{ path: "out/chart.svg", description: "Latency chart" }, { path: "out/gone.pdf" }]),
      end(at("2026-12-22T10:00:06Z"), 1),
    ], "Chart"),
    makeRecord("dsh:s2", "dsh", "/w/app", [
      user(at("2026-12-23T09:00:00Z"), "iterate the demo"),
      start(at("2026-12-23T09:00:01Z"), 1),
      delivered(at("2026-12-23T09:00:05Z"), 1, [{ path: "/w/app/demo.html", description: "Final prototype" }]),
      end(at("2026-12-23T09:00:06Z"), 1),
    ], "Final pass"),
  ];
  // A subagent's deliverables must not enter the personal artifact catalog.
  const child = makeRecord("dsh:child", "dsh", "/w/app", [
    user(at("2026-12-23T09:00:00Z"), "child"),
    start(at("2026-12-23T09:00:01Z"), 1),
    delivered(at("2026-12-23T09:00:02Z"), 1, [{ path: "/w/app/child.html" }]),
    end(at("2026-12-23T09:00:03Z"), 1),
  ], "Child");
  child.origin = "subagent";
  records.push(child);

  const existing = new Set(["/w/app/demo.html", "/w/app/reports/out.html", "/w/other/out/chart.svg"]);
  const listed = await createArtifactCatalog({ source: { records: async () => records, errors: () => ["codex: partial"] }, exists: async file => existing.has(file) })();

  assert.deepEqual(listed.artifacts.map(item => item.path), ["/w/app/demo.html", "/w/other/out/chart.svg", "/w/app/reports/out.html"], "newest first; deleted and non-artifact files are absent");
  assert.equal(listed.hidden, 1, "the deleted delivered PDF is counted as hidden");
  assert.equal(listed.total, 3);
  assert.equal(listed.truncated, false);
  assert.deepEqual(listed.warnings, ["codex: partial"]);

  const demo = listed.artifacts[0];
  assert.equal(demo.name, "demo.html");
  assert.equal(demo.kind, "html");
  assert.equal(demo.ext, "html");
  assert.equal(demo.delivered, true);
  assert.equal(demo.description, "Final prototype", "the latest description wins");
  assert.equal(demo.sessionId, "dsh:s2", "the latest session is the primary one");
  assert.equal(demo.sessionTitle, "Final pass");
  assert.equal(demo.occurrences, 2, "the same path appearing twice is merged");
  assert.equal(demo.firstAt, at("2026-12-21T09:00:05Z"));
  assert.equal(demo.lastAt, at("2026-12-23T09:00:05Z"));

  const html = listed.artifacts[2];
  assert.equal(html.created, true);
  assert.equal(html.delivered, false);
  assert.equal(html.source, "dsh");

  const chart = listed.artifacts[1];
  assert.equal(chart.path, "/w/other/out/chart.svg", "relative delivered paths resolve against the session cwd");
  assert.equal(chart.kind, "svg");
  assert.equal(chart.source, "codex");
  assert.equal(chart.sessionTitle, "Chart");
  assert.equal(chart.description, "Latency chart");
  assert.equal(listed.artifacts.some(item => item.path.includes("child")), false, "subagent artifacts are excluded");
});

test("catalog caps results and reports truncation", async () => {
  const events = [
    user(at("2026-12-21T09:00:00Z"), "lots of files"),
    start(at("2026-12-21T09:00:01Z"), 1),
    delivered(at("2026-12-21T09:00:05Z"), 1, Array.from({ length: 5 }, (_, i) => ({ path: `/w/app/f${i}.html` }))),
    end(at("2026-12-21T09:00:06Z"), 1),
  ];
  const record = makeRecord("dsh:s1", "dsh", "/w/app", events, "Lots");
  const listed = await createArtifactCatalog({ source: { records: async () => [record] }, exists: async () => true, max: 2 })();
  assert.equal(listed.artifacts.length, 2);
  assert.equal(listed.total, 5);
  assert.equal(listed.truncated, true);
});

test("catalog hides a local file once it disappears from the filesystem", async () => {
  const existing = new Set(["/w/home/demo.html"]);
  const record = makeRecord("dsh:s1", "dsh", "/w/home", [
    user(at("2026-12-21T09:00:00Z"), "write demo"),
    start(at("2026-12-21T09:00:01Z"), 1),
    delivered(at("2026-12-21T09:00:05Z"), 1, [{ path: "/w/home/demo.html" }]),
    end(at("2026-12-21T09:00:06Z"), 1),
  ], "Demo");
  const list = createArtifactCatalog({ source: { records: async () => [record] }, exists: async f => existing.has(f) });
  let listed = await list();
  assert.equal(listed.artifacts.length, 1);
  assert.equal(listed.hidden, 0);
  existing.delete("/w/home/demo.html");
  listed = await list();
  assert.equal(listed.artifacts.length, 0, "a deleted local file is no longer shown");
  assert.equal(listed.hidden, 1);
});

test("catalog uses compact artifact facts instead of rereading every transcript", async () => {
  let recordsCalled = 0;
  const source = {
    records: async () => { recordsCalled += 1; return []; },
    artifacts: async () => [{
      id: "dsh:s1", source: "dsh", title: "Demo", cwd: "/w/app", project: "app", personal: true,
      paths: [{ path: "/w/app/demo.html", at: at("2026-12-21T09:00:05Z"), delivered: true, created: false, description: "prototype" }],
    }],
    errors: () => [],
  };
  const listed = await createArtifactCatalog({ source, exists: async () => true })();
  assert.equal(recordsCalled, 0, "the full transcript path is not used when summaries carry the facts");
  assert.equal(listed.artifacts.length, 1);
  assert.equal(listed.artifacts[0].path, "/w/app/demo.html");
  assert.equal(listed.artifacts[0].delivered, true);
  assert.equal(listed.artifacts[0].description, "prototype");
  assert.equal(listed.artifacts[0].project, "app");
});

test("a fold summary carries compact artifact facts and personality", async () => {
  const { summarizeRecord } = await import("../lib/context-records.mjs");
  const record = makeRecord("dsh:s1", "dsh", "/w/app", [
    user(at("2026-12-21T09:00:00Z"), "build demo"),
    start(at("2026-12-21T09:00:01Z"), 1),
    call(at("2026-12-21T09:00:02Z"), 1, "c1", "write", { file_path: "/w/app/reports/out.html" }),
    call(at("2026-12-21T09:00:02Z"), 1, "c2", "write", { file_path: "/w/app/src/index.js" }),
    delivered(at("2026-12-21T09:00:05Z"), 1, [{ path: "/w/app/demo.html", description: "proto" }]),
    end(at("2026-12-21T09:00:06Z"), 1),
  ], "Demo");
  const summary = summarizeRecord(record);
  assert.equal(summary.personal, true);
  assert.deepEqual(summary.paths.map(f => [f.path, f.delivered, f.created]), [
    ["/w/app/demo.html", true, false],
    ["/w/app/reports/out.html", false, true],
  ], "delivered files plus artifact-extension created files only");
});

test("remote mirror files map to their remote paths and unsynced files are never reported as deleted", async () => {
  const mirrorRoot = "/virtual-mirrors/192.168.10.126-root-22/zmosg";
  const syncedAbs = `${mirrorRoot}/out/synced.html`;
  const unsyncedMirrorPath = `${mirrorRoot}/out/remote-only.pdf`;
  const localGone = "/w/local/local-deleted.html";
  const existing = new Set([syncedAbs]);

  const row = (id, cwd, paths) => ({ id, source: "dsh", title: id, cwd, project: "zmosg", personal: true, paths });
  const source = {
    artifacts: async () => [
      row("s1", mirrorRoot, [
        { path: "out/synced.html", at: 100, delivered: true, created: false, description: "synced" },
        { path: unsyncedMirrorPath, at: 200, delivered: true, created: false, description: "remote only" },
      ]),
      row("s2", "/w/local", [{ path: localGone, at: 300, delivered: false, created: true, description: "" }]),
    ],
    records: async () => { throw new Error("summary path should be used"); },
    errors: () => [],
  };
  const listed = await createArtifactCatalog({
    source,
    exists: async f => existing.has(f),
    listMirrors: () => [{ dir: mirrorRoot, remotePath: "/data2/zmosg", host: "192.168.10.126", username: "root", port: 22 }],
  })();

  assert.equal(listed.hidden, 1, "only the truly deleted local file is hidden");
  assert.equal(listed.artifacts.length, 2, "both the synced mirror copy and the unsynced remote file are listed");
  assert.equal(listed.remoteUnsynced, 1);

  const mirrorItem = listed.artifacts.find(i => i.description === "synced");
  assert.equal(mirrorItem.location, "mirror");
  assert.equal(mirrorItem.localAvailable, true);
  assert.equal(mirrorItem.path, syncedAbs);
  assert.equal(mirrorItem.remotePath, "/data2/zmosg/out/synced.html");
  assert.equal(mirrorItem.remoteLabel, "root@192.168.10.126:/data2/zmosg/out/synced.html");

  const remoteItem = listed.artifacts.find(i => i.description === "remote only");
  assert.equal(remoteItem.location, "remote");
  assert.equal(remoteItem.localAvailable, false);
  assert.equal(remoteItem.path, "/data2/zmosg/out/remote-only.pdf", "an unsynced mirror file is shown by its remote path");
  assert.equal(remoteItem.mirrorPath, unsyncedMirrorPath, "the local mirror path is kept for reference");
});

test("files under /tmp are marked temporary, never count as deleted when cleaned by the OS", async () => {
  const { isTempArtifactPath } = await import("../lib/artifacts.mjs");
  assert.equal(isTempArtifactPath("/tmp/a.png"), true);
  assert.equal(isTempArtifactPath("/private/tmp/sub/b.html"), true);
  assert.equal(isTempArtifactPath("/var/folders/ab/cdef/T/c.pdf", "/var/folders/ab/cdef/T/"), true);
  assert.equal(isTempArtifactPath("/tmp2/not-temp.png"), false, "prefix must be a full path segment");
  assert.equal(isTempArtifactPath("/Users/me/tmp/a.png"), false);

  const existingTemp = "/tmp/session-preview.png";
  const goneTemp = "/tmp/cleaned-by-os.png";
  const source = {
    artifacts: async () => [{
      id: "s1", source: "dsh", title: "Preview", cwd: "/w/app", project: "app", personal: true,
      paths: [
        { path: existingTemp, at: 200, delivered: true, created: false, description: "preview shot" },
        { path: goneTemp, at: 100, delivered: true, created: false, description: "old preview" },
      ],
    }],
    records: async () => [],
    errors: () => [],
  };
  const listed = await createArtifactCatalog({ source, exists: async f => f === existingTemp, listMirrors: () => [] })();
  assert.equal(listed.hidden, 0, "temp files cleaned by the OS never trigger a deleted-files warning");
  assert.equal(listed.tempCount, 1);
  assert.equal(listed.artifacts.length, 1);
  assert.equal(listed.artifacts[0].isTemp, true);
  assert.equal(listed.artifacts[0].path, existingTemp);
});
