import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { createWeeklyReviewService, registerWeeklyRoutes, WEEKLY_ROUTE, finalAssistantText, extractReviewSections, previousReviewFromLedger } from "../lib/weekly-routes.mjs";

function fakeSchedule() {
  const tasks = new Map();
  const calls = [];
  let sequence = 0;
  const stamp = "2026-12-25T00:00:00.000Z";
  const copy = task => ({ ...task });
  return {
    calls, tasks,
    async create(request) {
      calls.push(["create", request]);
      const id = `task-${++sequence}`;
      const task = {
        id, kind: "weekly", title: request.title, prompt: request.prompt, target: request.target,
        time: request.timing.weekly.time, timeZone: request.timing.weekly.time_zone, weekdays: request.timing.weekly.weekdays,
        scheduledAt: "2027-01-01T09:30:00.000Z", status: "active", updatedAt: stamp, lastDelivery: null,
      };
      tasks.set(id, task);
      return copy(task);
    },
    async view({ id }) {
      calls.push(["view", id]);
      return tasks.has(id) ? copy(tasks.get(id)) : { id, code: "schedule_not_found" };
    },
    async edit(request) {
      calls.push(["edit", request]);
      const task = tasks.get(request.id);
      if (!task) return { id: request.id, deleted: false, code: "schedule_not_found" };
      if (request.action === "delete") {
        tasks.delete(request.id);
        return { id: request.id, deleted: true };
      }
      const patch = request.patch ?? {};
      if (patch.title !== undefined) task.title = patch.title;
      if (patch.prompt !== undefined) task.prompt = patch.prompt;
      if (patch.target !== undefined) task.target = patch.target;
      if (patch.timing?.weekly) {
        task.time = patch.timing.weekly.time;
        task.timeZone = patch.timing.weekly.time_zone;
        task.weekdays = patch.timing.weekly.weekdays;
      }
      if (patch.active !== undefined) task.status = patch.active ? "active" : "paused";
      task.updatedAt = stamp;
      return copy(task);
    },
    async run({ id }) {
      calls.push(["run", id]);
      const task = tasks.get(id);
      if (!task) return { id, code: "schedule_not_found" };
      task.executionActive = true;
      return copy(task);
    },
  };
}

function tempFile(t) {
  const dir = mkdtempSync(join(tmpdir(), "focusing-weekly-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "dsh-focusing.weekly.json");
}

test("weekly config validates fields, normalizes time and persists across restarts", async t => {
  const file = tempFile(t);
  const service = createWeeklyReviewService({ file });
  const initial = await service.view();
  assert.equal(initial.ok, true);
  assert.equal(initial.configured, false, "a fresh profile reports no saved configuration");
  assert.equal(initial.scheduleAvailable, false);
  assert.equal(initial.config.weekday, 5);
  await assert.rejects(service.save({ weekday: 0 }), /weekday/);
  await assert.rejects(service.save({ time: "25:00" }), /time/);
  await assert.rejects(service.save({ timeZone: "Mars/Olympus" }), /timeZone/);
  await assert.rejects(service.save({ sources: ["nope"] }), /sources/);
  const saved = await service.save({ title: "Weekly App", timeZone: "Asia/Shanghai", weekday: 1, time: "9:30", sources: ["dsh", "codex", "dsh"], cwd: "/w/app", project: "app", language: "en" });
  assert.equal(saved.configured, true);
  assert.equal(saved.config.time, "09:30:00");
  assert.deepEqual(saved.config.sources, ["dsh", "codex"]);
  assert.equal(saved.config.cwd, "/w/app");
  const restarted = createWeeklyReviewService({ file });
  assert.equal((await restarted.view()).config.title, "Weekly App");
  assert.equal((await restarted.view()).config.timeZone, "Asia/Shanghai");
});

test("scheduling creates and updates a DSH weekly task, then pause/resume/run/delete delegate to Schedule", async t => {
  const file = tempFile(t);
  const schedule = fakeSchedule();
  const service = createWeeklyReviewService({ file, schedule: () => schedule });
  const created = await service.scheduleReview({ title: "Weekly App", timeZone: "Asia/Shanghai", weekday: 5, time: "17:30", sources: ["dsh", "codex"], cwd: "/w/app", project: "app", language: "en" });
  assert.equal(created.ok, true);
  assert.equal(created.task.id, "task-1");
  assert.equal(created.task.status, "active");
  assert.equal(created.config.taskId, "task-1");
  const createCall = schedule.calls.find(call => call[0] === "create")[1];
  assert.deepEqual(createCall.timing, { kind: "weekly", weekly: { time: "17:30:00", time_zone: "Asia/Shanghai", weekdays: [5] } });
  assert.deepEqual(createCall.target, { kind: "new", create: { cwd: "/w/app" } });
  assert.match(createCall.prompt, /evidence-first rules/);
  assert.match(createCall.prompt, /focus_week_evidence/);
  assert.match(createCall.prompt, /Never invent files/);
  assert.match(createCall.prompt, /previousReview/);
  assert.match(createCall.prompt, /Do not modify source sessions/);
  assert.match(createCall.prompt, /Workspace: \/w\/app/);
  assert.match(createCall.prompt, /Write in English/);

  const updated = await service.scheduleReview({ time: "18:00", weekday: 3 });
  assert.equal(updated.task.id, "task-1");
  assert.equal(schedule.tasks.size, 1, "scheduling again updates the linked task");
  const edits = schedule.calls.filter(call => call[0] === "edit");
  assert.equal(edits.length, 1);
  assert.equal(edits[0][1].action, "update");
  assert.equal(edits[0][1].patch.timing.weekly.time, "18:00:00");
  assert.deepEqual(edits[0][1].patch.timing.weekly.weekdays, [3]);

  const paused = await service.pause();
  assert.equal(paused.task.status, "paused");
  assert.equal((await service.resume()).task.status, "active");
  const ran = await service.runNow();
  assert.equal(ran.task.executionActive, true);
  assert.ok(schedule.calls.some(call => call[0] === "run" && call[1] === "task-1"));

  const removed = await service.deleteTask();
  assert.equal(removed.ok, true);
  assert.equal(removed.config.taskId, null);
  assert.equal(removed.task, null);
  assert.equal(schedule.tasks.size, 0);
  assert.equal((await service.pause()).reason, "not-scheduled");
});

test("missing Schedule service degrades explicitly and a deleted task can be recreated", async t => {
  const file = tempFile(t);
  const unavailable = createWeeklyReviewService({ file });
  assert.equal((await unavailable.scheduleReview({})).reason, "no-schedule");

  const schedule = fakeSchedule();
  const service = createWeeklyReviewService({ file, schedule });
  await service.scheduleReview({ title: "Weekly" });
  schedule.tasks.delete("task-1");
  const missing = await service.view();
  assert.equal(missing.taskMissing, true);
  const recreated = await service.scheduleReview({});
  assert.equal(recreated.task.id, "task-2");
  assert.equal(recreated.config.taskId, "task-2");
});

test("weekly route exposes GET state and POST actions with validated errors", async t => {
  const file = tempFile(t);
  const schedule = fakeSchedule();
  let route;
  const child = {
    get: name => name === "schedule" ? schedule : undefined,
    effect: fn => fn(),
    connection: { fetch: { register: registered => { route = registered; return () => {}; } } },
  };
  registerWeeklyRoutes(child, { file });
  assert.equal(route.path, WEEKLY_ROUTE);
  assert.deepEqual(route.methods, ["GET", "POST"]);
  const call = async (method = "GET", body) => {
    const response = await route.fetch(new Request(`http://host${WEEKLY_ROUTE}`, { method, ...(body === undefined ? {} : { body }) }));
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await call()).body.ok, true);
  assert.equal((await call("POST", "{")).status, 400);
  assert.equal((await call("POST", JSON.stringify({ action: "explode" }))).status, 400);
  const scheduled = await call("POST", JSON.stringify({ action: "schedule", config: { timeZone: "Asia/Shanghai", weekday: 5, time: "17:00" } }));
  assert.equal(scheduled.body.ok, true);
  assert.equal(scheduled.body.task.id, "task-1");
  const paused = await call("POST", JSON.stringify({ action: "pause" }));
  assert.equal(paused.body.task.status, "paused");
  const invalid = await call("POST", JSON.stringify({ action: "save", config: { weekday: 9 } }));
  assert.equal(invalid.status, 500);
  assert.equal(invalid.body.reason, "failed");
});

function scriptedSchedule(deliveries) {
  return {
    async view() { return { id: "task-1", title: "Weekly App", status: "active", time: "17:00:00", timeZone: "Asia/Shanghai", weekdays: [5], scheduledAt: "2026-12-25T09:00:00.000Z", target: { kind: "new" } }; },
    async history({ id, limit }) { return { id, records: deliveries.slice(0, limit), earlierRecordsUnavailable: false, earlierRecordsPruned: false }; },
    async create() { throw new Error("not used"); },
    async edit() { throw new Error("not used"); },
  };
}

const assistant = (text, time) => ({ type: "assistant/message", time, data: { message: { content: [{ type: "text", text }] } } });

test("finalAssistantText picks the last text block and ignores non-text or empty assistant messages", () => {
  assert.equal(finalAssistantText([]), "");
  assert.equal(finalAssistantText([assistant("first idea", 1), { type: "user/message", time: 2, data: {} }, assistant("  final report  ", 3)]), "final report");
  assert.equal(finalAssistantText([assistant("final", 1), assistant([], 2)]), "final", "an empty trailing message does not erase the report");
  assert.equal(finalAssistantText([{ type: "assistant/message", time: 1, data: { message: { content: "plain string" } } }]), "plain string");
});

test("syncing DSH Schedule deliveries records the week, caches the final report and persists the ledger", async t => {
  const file = tempFile(t);
  const deliveries = [
    { messageId: "m3", targetSessionId: "s3", scheduledAt: "2026-12-25T09:00:00.000Z", deliveredAt: "2026-12-25T09:00:05.000Z", prompt: "weekly" },
    { messageId: "m2", targetSessionId: "s2", scheduledAt: "2026-12-18T09:00:00.000Z", deliveredAt: "2026-12-26T09:00:05.000Z" },
    { messageId: "m1", targetSessionId: "s1", scheduledAt: "2026-12-11T09:00:00.000Z", deliveredAt: "2026-12-11T09:00:05.000Z" },
  ];
  const sessionReads = [];
  const sessions = {
    s1: [assistant("## Week 50 review\n\nShipped the importer.", 10)],
    s2: [],
    s3: [assistant("## Week 52 review\n\nFinished importer tests. 6 files changed.", 20)],
  };
  const readSession = async id => {
    sessionReads.push(id);
    return { events: sessions[id] };
  };
  const service = createWeeklyReviewService({ file, schedule: scriptedSchedule(deliveries), readSession, now: () => Date.parse("2026-12-27T00:00:00.000Z") });
  await service.save({ taskId: "task-1", timeZone: "Asia/Shanghai" });
  const state = await service.view();
  assert.equal(state.ok, true);
  assert.deepEqual(state.history.map(entry => entry.key), ["m3", "m2", "m1"], "newest delivery first");
  assert.deepEqual(state.history.map(entry => entry.week), ["2026-W52", "2026-W51", "2026-W50"], "week follows the occurrence in the configured time zone");
  assert.equal(state.history[0].status, "ready");
  assert.equal(state.history[1].status, "pending", "a delivery whose session has no assistant text yet stays pending");
  assert.equal(state.history[2].status, "ready");
  assert.equal(state.history[0].report, undefined, "the list omits full report text");
  assert.ok(state.history[0].reportChars > 0);

  const entry = await service.readEntry("m3");
  assert.match(entry.report, /Finished importer tests/);
  assert.equal(entry.sessionId, "s3");
  assert.match((await service.readEntry("2026-W50")).report, /Shipped the importer/);
  assert.equal(await service.readEntry("missing"), null);

  // A second view does not reread a settled report; pending ones are retried and refresh.
  sessions.s2 = [assistant("## Week 51 review\n\nNow available.", 30)];
  const readsBefore = sessionReads.length;
  const refreshed = await service.view();
  assert.ok(sessionReads.slice(readsBefore).includes("s2"));
  assert.equal(sessionReads.slice(readsBefore).includes("s3"), false, "settled reports stay cached");
  assert.equal(refreshed.history.find(item => item.key === "m2").status, "ready");

  // Restarting reads the persisted ledger without any session reads.
  const restartedReads = [];
  const restarted = createWeeklyReviewService({ file, schedule: scriptedSchedule(deliveries), readSession: async id => { restartedReads.push(id); return { events: sessions[id] }; } });
  const afterRestart = await restarted.history();
  assert.equal(afterRestart.entries.length, 3);
  assert.equal((await restarted.readEntry("m2")).report, "## Week 51 review\n\nNow available.");
  assert.deepEqual(restartedReads, []);
  const historyFiles = (await import("node:fs")).readdirSync(join(file, ".."));
  assert.ok(historyFiles.includes("dsh-focusing.weekly.history.json"));
});

test("unreadable report sessions are marked unavailable and retried only on manual sync", async t => {
  const file = tempFile(t);
  let fail = true;
  let reads = 0;
  const deliveries = [{ messageId: "m1", targetSessionId: "s1", scheduledAt: "2026-12-25T09:00:00.000Z", deliveredAt: "2026-12-31T09:00:00.000Z" }];
  const service = createWeeklyReviewService({
    file, schedule: scriptedSchedule(deliveries), now: () => Date.parse("2026-12-31T10:00:00.000Z"),
    readSession: async () => { reads += 1; if (fail) throw new Error("log transiently unavailable"); return { events: [assistant("recovered report", 1)] }; },
  });
  await service.save({ taskId: "task-1" });
  let state = await service.view();
  assert.equal(state.history[0].status, "unavailable");
  assert.equal(state.history[0].reportChars, 0);
  const afterView = reads;
  await service.view();
  assert.equal(reads, afterView, "automatic views do not hammer a broken session read");
  fail = false;
  await service.syncHistory("manual");
  state = await service.view();
  assert.equal(state.history[0].status, "ready");
  assert.match((await service.readEntry("m1")).report, /recovered report/);
});

test("weekly route returns an entry report and keeps view listing summary-only", async t => {
  const file = tempFile(t);
  const schedule = scriptedSchedule([{ messageId: "m1", targetSessionId: "s1", scheduledAt: "2026-12-25T09:00:00.000Z", deliveredAt: "2026-12-25T09:00:05.000Z" }]);
  let route;
  const child = {
    get: name => name === "schedule" ? schedule : name === "sessionQuery" ? { readSession: async () => ({ events: [assistant("# Report body", 1)] }) } : undefined,
    effect: fn => fn(),
    connection: { fetch: { register: registered => { route = registered; return () => {}; } } },
  };
  registerWeeklyRoutes(child, { file });
  const get = async query => { const response = await route.fetch(new Request(`http://host${WEEKLY_ROUTE}${query}`)); return { status: response.status, body: await response.json() }; };
  // No task configured yet: route falls back to config without touching schedule history.
  assert.equal((await get("")).body.task, null);
  await route.fetch(new Request(`http://host${WEEKLY_ROUTE}`, { method: "POST", body: JSON.stringify({ action: "save", config: { taskId: "task-1" } }) }));
  const listed = await get("");
  assert.equal(listed.body.history.length, 1);
  assert.equal(listed.body.history[0].report, undefined);
  const single = await get("?entry=m1");
  assert.equal(single.status, 200);
  assert.equal(single.body.entry.report, "# Report body");
  assert.equal((await get("?entry=nope")).status, 404);
  const synced = await route.fetch(new Request(`http://host${WEEKLY_ROUTE}`, { method: "POST", body: JSON.stringify({ action: "sync" }) }));
  assert.equal((await synced.json()).history[0].status, "ready");
});

test("extractReviewSections reads declared priority and carry-over lists in Chinese and English", () => {
  const zh = [
    "# 第 52 周复盘", "", "## 本周主线", "- 完成导入器", "", "## 上周未闭环", "- 合并 PR", "- 发布 v0.3", "", "## 下周优先事项", "1. 补文档", "2. 清理旧报告能力", "- **发布 v0.3 验收**", "", "## 证据与引用", "- dsh:s1",
  ].join("\n");
  const sections = extractReviewSections(zh);
  assert.deepEqual(sections.carryOver, ["合并 PR", "发布 v0.3"]);
  assert.deepEqual(sections.nextPriorities, ["补文档", "清理旧报告能力", "发布 v0.3 验收"]);
  const en = ["## Carry-over", "- Ship the importer", "## Next priorities", "* Write docs", "## Evidence", "- codex:c1"].join("\n");
  assert.deepEqual(extractReviewSections(en), {
    nextPriorities: ["Write docs"], carryOver: ["Ship the importer"], headings: ["Carry-over", "Next priorities", "Evidence"],
  });
  assert.deepEqual(extractReviewSections(""), { nextPriorities: [], carryOver: [], headings: [] });
  const many = ["## Next steps", ...Array.from({ length: 20 }, (_, i) => `- item ${i}`)].join("\n");
  assert.equal(extractReviewSections(many).nextPriorities.length, 12);
});

test("previousReviewFromLedger picks the nearest earlier ready report and ignores pending or later ones", () => {
  const ledger = [
    { key: "m4", week: "2026-W52", status: "ready", report: "## 下周优先事项\n- later", scheduledAt: "2026-12-25T09:00:00Z", deliveredAt: "2026-12-25T09:00:01Z", title: "W" },
    { key: "m3", week: "2026-W51", status: "ready", report: "## 下周优先事项\n- finish tests\n## 上周未闭环\n- merge PR", scheduledAt: "2026-12-18T09:00:00Z", deliveredAt: "2026-12-18T09:00:01Z", title: "W" },
    { key: "m2", week: "2026-W50", status: "ready", report: "## Next priorities\n- older", scheduledAt: "2026-12-11T09:00:00Z", deliveredAt: "2026-12-11T09:00:01Z", title: "W" },
    { key: "m1", week: "2026-W49", status: "pending", report: "", scheduledAt: "2026-12-04T09:00:00Z", deliveredAt: "2026-12-04T09:00:01Z", title: "W" },
  ];
  const previous = previousReviewFromLedger(ledger, { week: "2026-W52" });
  assert.equal(previous.week, "2026-W51");
  assert.equal(previous.key, "m3");
  assert.deepEqual(previous.nextPriorities, ["finish tests"]);
  assert.deepEqual(previous.carryOver, ["merge PR"]);
  assert.equal(previousReviewFromLedger(ledger, { week: "2026-W49" }), null);
  const explicit = previousReviewFromLedger(ledger, { start: Date.parse("2026-12-19T00:00:00Z") });
  assert.equal(explicit.week, "2026-W51");
});
