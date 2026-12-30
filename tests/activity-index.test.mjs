import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRecordIndex, revisionMtime } from "../lib/record-index.mjs";

test("revisionMtime accepts current and legacy persistence revision shapes", () => {
  const mtimeNs = "1798430000123456789";
  assert.equal(revisionMtime(`dev:ino:size:${mtimeNs}:ctime`), 1798430000123);
  assert.equal(revisionMtime(`p:dev:ino:size:${mtimeNs}:ctime`), 1798430000123);
  assert.equal(revisionMtime("not-a-revision"), undefined);
});
import { activityCalendar } from "../lib/activity.mjs";
import { isPersonal } from "../lib/context-records.mjs";

test("calendar summaries survive restart and only reread changed sessions", async () => {
  const directory = resolve(mkdtempSync(join(tmpdir(), "focusing-activity-index-")));
  try {
    const file = join(directory, "activity-index.json");
    const at = Date.UTC(2026, 9, 29, 12);
    const stored = new Map([
      ["user", { revision: "1", header: { id: "user", createdAt: at, depth: 0 }, events: [
        { type: "user/message", time: at, data: { source: { kind: "user" }, content: [{ type: "text", text: "hello" }] } },
        { type: "turn/start", time: at + 1, data: { turn: 1 } },
        { type: "tool/call", time: at + 2, data: { turn: 1, callId: "c1", name: "read", arguments: "{}" } },
        { type: "turn/end", time: at + 3, data: { turn: 1 } },
      ] }],
      ["child", { revision: "1", header: { id: "child", createdAt: at, delegationDepth: 1 }, events: [
        { type: "user/message", time: at, data: { source: { kind: "user" }, content: [{ type: "text", text: "delegated" }] } },
        { type: "turn/start", time: at + 1, data: { turn: 1 } },
        { type: "turn/end", time: at + 2, data: { turn: 1 } },
      ] }],
    ]);
    const reads = [];
    const services = () => ({
      sessions: { list: () => [] },
      persistence: { list: async () => [...stored.values()].map(row => ({ header: row.header, revision: row.revision })) },
      query: { readSession: async id => { reads.push(id); return { events: stored.get(id).events }; } },
    });
    const window = { since: at - 1000 };
    const first = createRecordIndex(services, { activityFile: file });
    const records = await first.activityRecords(window);
    const calendar = activityCalendar([{ source: "dsh", records: records.filter(isPersonal) }], { start: at - 1000, end: at + 86400000 });
    assert.equal(calendar.total, 1);
    assert.equal(calendar.days.find(day => day.turns).calls, 1);
    assert.deepEqual(reads.sort(), ["child", "user"]);
    const cached = readFileSync(file, "utf8");
    assert.ok(!cached.includes("hello") && !cached.includes("delegated"), "cache contains counts, not conversation text");

    const restarted = createRecordIndex(services, { activityFile: file });
    assert.equal((await restarted.activityRecords(window)).length, 2);
    assert.deepEqual(reads.sort(), ["child", "user"], "a restart does not reread the logs");
    assert.equal(readFileSync(file, "utf8"), cached, "an unchanged visit does not rewrite the cache");

    stored.get("user").revision = "2";
    await restarted.activityRecords(window);
    assert.deepEqual(reads.sort(), ["child", "user", "user"], "only a changed session is folded again");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the records list comes from the durable index and never refolds an unchanged session", async () => {
  const directory = resolve(mkdtempSync(join(tmpdir(), "focusing-records-index-")));
  try {
    const activity = join(directory, "activity-index.json");
    const recordsFile = join(directory, "records-index.json");
    const at = Date.UTC(2026, 9, 29, 12);
    const stored = new Map([
      ["s1", { revision: "1:2:3:1:0", header: { id: "s1", cwd: "/w/app", createdAt: at }, events: [
        { type: "user/message", time: at, data: { source: { kind: "user" }, content: [{ type: "text", text: "fix the login form" }] } },
        { type: "turn/start", time: at + 1, data: { turn: 1 } },
        { type: "assistant/message", time: at + 2, data: { turn: 1, message: { content: [{ type: "text", text: "repaired the redirect" }] } } },
        { type: "turn/end", time: at + 3, data: { turn: 1 } },
      ] }],
    ]);
    const reads = [];
    const services = () => ({
      sessions: { list: () => [] },
      persistence: { list: async () => [...stored.values()].map(row => ({ header: row.header, revision: row.revision })) },
      query: { readSession: async id => { reads.push(id); return { events: stored.get(id).events }; } },
    });
    const first = createRecordIndex(services, { activityFile: activity, summaryFile: recordsFile });
    const rows = await first.timelines({ since: 0 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].summary.title, "fix the login form", "the row keeps what the list shows");
    assert.equal(rows[0].summary.cwd, "/w/app");
    assert.deepEqual(reads, ["s1"]);

    const restarted = createRecordIndex(services, { activityFile: activity, summaryFile: recordsFile });
    const again = await restarted.timelines({ since: 0 });
    assert.deepEqual(reads, ["s1"], "a restart draws the list without reading the transcript");
    assert.equal(again[0].summary.gist, "repaired the redirect");

    assert.ok(readFileSync(recordsFile, "utf8").includes("fix the login form"), "the rows live in their own file");
    assert.ok(!readFileSync(activity, "utf8").includes("fix the login form"), "the calendar cache stays free of conversation text");

    stored.get("s1").revision = "1:2:4:2:0";
    await restarted.timelines({ since: 0 });
    assert.deepEqual(reads, ["s1", "s1"], "only a changed session is folded again");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed refresh keeps the last durable record and reports why it may be stale", async () => {
  const directory = resolve(mkdtempSync(join(tmpdir(), "focusing-records-fallback-")));
  try {
    const activity = join(directory, "activity-index.json");
    const recordsFile = join(directory, "records-index.json");
    const at = Date.UTC(2026, 9, 29, 12);
    let revision = "1:2:3:1:0";
    let failure = null;
    const stored = new Map([
      ["s1", { header: { id: "s1", cwd: "/w/app", createdAt: at }, events: [
        { type: "user/message", time: at, data: { source: { kind: "user" }, content: [{ type: "text", text: "fix login" }] } },
        { type: "turn/start", time: at + 1, data: { turn: 1 } },
        { type: "turn/end", time: at + 2, data: { turn: 1 } },
      ] }],
    ]);
    const services = () => ({
      sessions: { list: () => [] },
      persistence: { list: async () => [{ header: stored.get("s1").header, revision }] },
      query: { readSession: async id => { if (failure) throw failure; return { events: stored.get(id).events }; } },
    });
    const first = createRecordIndex(services, { activityFile: activity, summaryFile: recordsFile });
    assert.equal((await first.timelines({ since: at - 1000 })).length, 1);

    revision = "1:2:4:2:0";
    failure = new Error("session log unreadable");
    const restarted = createRecordIndex(services, { activityFile: activity, summaryFile: recordsFile });
    const rows = await restarted.timelines({ since: at - 1000 });
    assert.equal(rows.length, 1, "a known session is not presented as no work");
    assert.equal(rows[0].summary.title, "fix login");
    assert.match(restarted.errors().join("\n"), /session log unreadable/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a stored session is read from its persistence handle, not through a fresh catalogue listing", async () => {
  const directory = resolve(mkdtempSync(join(tmpdir(), "focusing-direct-read-")));
  try {
    const at = Date.UTC(2026, 9, 29, 12);
    const events = [
      { type: "user/message", time: at, data: { source: { kind: "user" }, content: [{ type: "text", text: "fix login" }] } },
      { type: "turn/start", time: at + 1, data: { turn: 1 } },
      { type: "turn/end", time: at + 2, data: { turn: 1 } },
    ];
    let closed = 0;
    const opened = [];
    const services = () => ({
      sessions: { list: () => [] },
      persistence: {
        list: async () => [{ header: { id: "s1", cwd: "/w/app", createdAt: at }, revision: "p:1:2:3:1:0" }],
        open: async (id, access) => { opened.push([id, access]); return { read: async () => ({ events }), close: async () => { closed += 1; } }; },
      },
      query: { readSession: async () => { throw new Error("the query service must not be used"); } },
    });
    const index = createRecordIndex(services, { activityFile: join(directory, "a.json"), summaryFile: join(directory, "r.json") });
    const rows = await index.timelines({ since: 0 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].summary.title, "fix login");
    assert.deepEqual(opened, [["s1", "read"]], "the log is opened once for reading");
    assert.equal(closed, 1, "the read handle is always closed");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an interrupted stored log is closed in the fold like the query service does", async () => {
  const directory = resolve(mkdtempSync(join(tmpdir(), "focusing-interrupted-")));
  try {
    const at = Date.UTC(2026, 9, 29, 12);
    const events = [
      { type: "user/message", time: at, data: { source: { kind: "user" }, content: [{ type: "text", text: "run long task" }] } },
      { type: "turn/start", time: at + 1, data: { turn: 1 } },
    ];
    const services = () => ({
      sessions: { list: () => [] },
      persistence: {
        list: async () => [{ header: { id: "s1", cwd: "/w/app", createdAt: at }, revision: "p:1:2:3:1:0" }],
        open: async () => ({ read: async () => ({ events }), close: async () => {} }),
      },
      query: { readSession: async () => { throw new Error("not used"); } },
    });
    const index = createRecordIndex(services, { activityFile: join(directory, "a.json"), summaryFile: join(directory, "r.json") });
    const rows = await index.timelines({ since: 0 });
    assert.equal(rows[0].summary.running, false, "a dead writer's leftover open turn is not shown as running");
    assert.equal(rows[0].summary.unfinished, false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("concurrent page loads share one catalogue listing and one session fold", async () => {
  const directory = resolve(mkdtempSync(join(tmpdir(), "focusing-coalesce-")));
  try {
    const at = Date.UTC(2026, 9, 29, 12);
    const events = [
      { type: "user/message", time: at, data: { source: { kind: "user" }, content: [{ type: "text", text: "hello" }] } },
      { type: "turn/start", time: at + 1, data: { turn: 1 } },
      { type: "turn/end", time: at + 2, data: { turn: 1 } },
    ];
    let listings = 0, reads = 0;
    const wait = () => new Promise(resolve => setTimeout(resolve, 5));
    const services = () => ({
      sessions: { list: () => [] },
      persistence: { list: async () => { listings += 1; await wait(); return [{ header: { id: "s1", cwd: "/w/app", createdAt: at }, revision: "1:2:3:1:0" }]; } },
      query: { readSession: async () => { reads += 1; await wait(); return { events }; } },
    });
    const index = createRecordIndex(services, { activityFile: join(directory, "a.json"), summaryFile: join(directory, "r.json") });
    const [first, second] = await Promise.all([index.timelines({ since: 0 }), index.timelines({ since: 0 })]);
    assert.equal(first.length, 1);
    assert.equal(second.length, 1);
    assert.equal(listings, 1, "the simultaneously mounted calendar and list share one listing");
    assert.equal(reads, 1, "the same revision is folded once");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a live session changing on every event does not rewrite the durable index", async () => {
  const directory = resolve(mkdtempSync(join(tmpdir(), "focusing-live-")));
  try {
    const at = Date.UTC(2026, 9, 29, 12);
    const activityFile = join(directory, "a.json");
    const summaryFile = join(directory, "r.json");
    const events = [
      { type: "user/message", time: at, data: { source: { kind: "user" }, content: [{ type: "text", text: "live work" }] } },
      { type: "turn/start", time: at + 1, data: { turn: 1 } },
      { type: "turn/end", time: at + 2, data: { turn: 1 } },
    ];
    const live = { id: "live", seq: 3, header: { id: "live", cwd: "/w/app", createdAt: at }, snapshotEvents: (from, to) => events.slice(from, to) };
    const services = () => ({
      sessions: { list: () => [live] },
      persistence: { list: async () => [] },
      query: { readSession: async () => { throw new Error("live sessions never read storage"); } },
    });
    const index = createRecordIndex(services, { activityFile, summaryFile });
    const first = await index.timelines({ since: 0 });
    assert.equal(first.length, 1);
    assert.equal(existsSync(activityFile), false, "a live-only change creates no index file");
    assert.equal(existsSync(summaryFile), false);
    events.push({ type: "turn/start", time: at + 3, data: { turn: 2 } });
    live.seq = events.length;
    const second = await index.timelines({ since: 0 });
    assert.equal(second.length, 1);
    assert.equal(existsSync(activityFile), false, "each new live event still writes nothing");
    assert.equal(existsSync(summaryFile), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("opening one record's detail reuses the fold the list just produced", async () => {
  const directory = resolve(mkdtempSync(join(tmpdir(), "focusing-recent-")));
  try {
    const at = Date.UTC(2026, 9, 29, 12);
    const events = [
      { type: "user/message", time: at, data: { source: { kind: "user" }, content: [{ type: "text", text: "hello" }] } },
      { type: "turn/start", time: at + 1, data: { turn: 1 } },
      { type: "turn/end", time: at + 2, data: { turn: 1 } },
    ];
    let reads = 0;
    const services = () => ({
      sessions: { list: () => [] },
      persistence: { list: async () => [{ header: { id: "s1", cwd: "/w/app", createdAt: at }, revision: "1:2:3:1:0" }] },
      query: { readSession: async () => { reads += 1; return { events }; } },
    });
    const index = createRecordIndex(services, { activityFile: join(directory, "a.json"), summaryFile: join(directory, "r.json") });
    await index.timelines({ since: 0 });
    assert.equal(reads, 1);
    const detail = await index.record("s1");
    assert.equal(detail.turns.length, 1);
    assert.equal(reads, 1, "the detail view does not decompress the log again");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('imported sessions list from their durable summaries without re-streaming transcripts', async () => {
  const { writeFileSync } = await import("node:fs");
  const { createTranscriptIndex } = await import("../lib/transcript-index.mjs");
  const { createContextSource } = await import("../lib/context-source.mjs");
  const { foldRecord } = await import("../lib/context-records.mjs");

  const directory = resolve(mkdtempSync(join(tmpdir(), "focusing-imported-tl-")));
  try {
    const at = Date.UTC(2026, 9, 29, 12);
    const makeLog = (id, text) => ({
      id, cwd: "/w/imported", createdAt: at,
      events: [
        { type: "user/message", time: at, data: { source: { kind: "user" }, content: [{ type: "text", text }] } },
        { type: "turn/start", time: at + 1, data: { turn: 1 } },
        { type: "turn/end", time: at + 2, data: { turn: 1, reason: { kind: "completed" } } },
      ],
    });
    const p1 = join(directory, "rollout-1.jsonl");
    const p2 = join(directory, "rollout-2.jsonl");
    writeFileSync(p1, JSON.stringify(makeLog("c1", "first imported task")));
    writeFileSync(p2, JSON.stringify(makeLog("c2", "second imported task")));

    let indexedStreams = 0, fullReads = 0;
    const streamFile = async (path, onEvent) => {
      indexedStreams += 1;
      const doc = JSON.parse(readFileSync(path, "utf8"));
      for (const event of doc.events) onEvent(event);
      return { id: doc.id, cwd: doc.cwd, createdAt: doc.createdAt };
    };
    const cacheFile = join(directory, "codex-index.json");
    let index = createTranscriptIndex({ home: directory, fold: foldRecord, cacheFile, listFiles: () => [{ path: p1 }, { path: p2 }], streamFile, source: "codex", version: 4 });
    await index.settle();
    assert.equal(indexedStreams, 2, "initial index reads each file once");

    const fullStream = async (path, onEvent) => {
      fullReads += 1;
      const doc = JSON.parse(readFileSync(path, "utf8"));
      for (const event of doc.events) onEvent(event);
      return { id: doc.id, cwd: doc.cwd, createdAt: doc.createdAt };
    };
    const nativeStub = { errors: () => [], timelines: async () => [], records: async () => [], record: async () => undefined };
    const buildSource = idx => createContextSource(nativeStub, {
      codex: {
        chats: async () => { await idx.settle(); return idx.refresh().map(c => ({ ...c, title: c.title || c.firstPrompt })); },
        stream: fullStream,
      },
    });

    const first = await buildSource(index).timelines({ since: 0 });
    assert.equal(first.length, 2);
    assert.equal(first[0].summary.source, "codex");
    assert.ok(first.some(r => r.summary.title === "first imported task"));
    assert.ok(first[0].turns.length === 1, "the list row carries turn timings for range filtering");
    assert.equal(fullReads, 0, "listing imported sessions never streams full transcripts");

    // Simulate a restart: a fresh index + fresh context source over the same cache file.
    index = createTranscriptIndex({ home: directory, fold: foldRecord, cacheFile, listFiles: () => [{ path: p1 }, { path: p2 }], streamFile, source: "codex", version: 4 });
    const restarted = await buildSource(index).timelines({ since: 0 });
    assert.equal(restarted.length, 2);
    assert.equal(fullReads, 0, "after a restart unchanged imports are still not read");
    assert.equal(indexedStreams, 2, "restart does not re-index unchanged files");

    // Change one file: only that file is re-indexed once; listing still never full-reads.
    const grown = makeLog("c1", "first imported task updated");
    grown.events.push({ type: "user/message", time: at + 10, data: { source: { kind: "user" }, content: [{ type: "text", text: "follow-up" }] } });
    writeFileSync(p1, JSON.stringify(grown));
    const afterEdit = await buildSource(index).timelines({ since: 0 });
    assert.equal(afterEdit.length, 2);
    assert.equal(indexedStreams, 3, "only the changed file was re-indexed");
    assert.equal(fullReads, 0, "the changed file is indexed once, never read a second time by the list");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
