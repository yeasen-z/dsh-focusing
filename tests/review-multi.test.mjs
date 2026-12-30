import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createWeeklyReviewService, ruleTiming, computeManualWindow,
  defaultRulesFor, reviewPrompt, cadenceForPeriod,
} from "../lib/weekly-routes.mjs";

function fakeMultiSchedule() {
  const tasks = new Map();
  const histories = new Map();
  let seq = 0;
  return {
    tasks, histories,
    async create(request) {
      const id = `task-${++seq}`;
      const task = {
        id, title: request.title, prompt: request.prompt, target: request.target,
        kind: request.timing.kind, timing: request.timing,
        time: request.timing.daily?.time || request.timing.weekly?.time || "",
        status: "active", scheduledAt: request.timing.at || "2027-01-02T00:00:00.000Z",
      };
      tasks.set(id, task);
      return { ...task };
    },
    async view({ id }) { return tasks.has(id) ? { ...tasks.get(id) } : { id, code: "schedule_not_found" }; },
    async edit({ id, action, patch }) {
      const task = tasks.get(id);
      if (!task) return { id, code: "schedule_not_found" };
      if (action === "delete") { tasks.delete(id); return { deleted: true, id }; }
      if (patch?.title) task.title = patch.title;
      if (patch?.prompt) task.prompt = patch.prompt;
      if (patch?.timing) task.timing = patch.timing;
      if (patch?.active !== undefined) task.status = patch.active ? "active" : "paused";
      return { ...task };
    },
    async history({ id }) { return { id, records: histories.get(id) || [] }; },
  };
}

const tempFile = t => {
  const dir = mkdtempSync(join(tmpdir(), "focusing-multi-review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "weekly.json");
};

const assistant = (text, time) => ({ type: "assistant/message", time, data: { message: { content: [{ type: "text", text }] } } });

test("daily, weekly and monthly rules run as independent Schedule tasks simultaneously", async t => {
  const file = tempFile(t);
  const schedule = fakeMultiSchedule();
  const service = createWeeklyReviewService({ file, schedule: () => schedule });

  const day = await service.scheduleRule({ ruleId: "day", time: "21:30", framework: "report", timeZone: "Asia/Shanghai" });
  assert.equal(day.ok, true);
  const week = await service.scheduleRule({ ruleId: "week", time: "17:00", weekday: 5, framework: "review", timeZone: "Asia/Shanghai" });
  const month = await service.scheduleRule({ ruleId: "month", time: "09:00", monthDay: 1, framework: "report", timeZone: "Asia/Shanghai" });

  assert.equal(schedule.tasks.size, 3, "three independent tasks exist in DSH Schedule");
  assert.equal(day.rule.task.kind, "daily");
  assert.equal(week.rule.task.kind, "weekly");
  assert.equal(month.rule.task.kind, "cron");
  assert.equal(schedule.tasks.get(month.rule.taskId).timing.cron.expression, "0 9 1 * *");

  // Turn daily off; weekly and monthly remain active.
  const toggled = await service.toggleRule({ ruleId: "day", enabled: false });
  const states = Object.fromEntries(toggled.rules.map(r => [r.cadence, r.task?.status]));
  assert.equal(states.day, "paused");
  assert.equal(states.week, "active");
  assert.equal(states.month, "active");

  // Survives restart.
  const restarted = createWeeklyReviewService({ file, schedule: () => schedule });
  const view = await restarted.view();
  assert.equal(view.rules.filter(r => r.taskId).length, 3);
  assert.deepEqual(Object.fromEntries(view.rules.map(r => [r.cadence, r.enabled])), { day: false, week: true, month: true });
});

test("manual daily generation uses exact local-midnight ISO window in the chosen time zone", async t => {
  const schedule = fakeMultiSchedule();
  const now = Date.parse("2026-12-29T12:00:00.000Z");
  const service = createWeeklyReviewService({ file: tempFile(t), schedule: () => schedule, now: () => now });
  const result = await service.generate({ cadence: "day", date: "2026-12-28", framework: "report", timeZone: "Asia/Shanghai", sources: ["dsh", "codex"] });
  assert.equal(result.ok, true);
  assert.equal(result.started.label, "2026-12-28");
  const task = schedule.tasks.get(result.started.taskId);
  assert.equal(task.kind, "at", "manual run uses a one-shot at schedule task");
  assert.match(task.prompt, /start: "2026-12-27T16:00:00.000Z"/, "2026-12-28 00:00 in Shanghai is previous day 16:00Z");
  assert.match(task.prompt, /end: "2026-12-28T16:00:00.000Z"/, "exclusive end is next midnight in Shanghai");
  assert.match(task.prompt, /Never pass week together with start and end/);
  assert.match(task.prompt, /Key outcomes/);

});

test("manual run deliveries land in the shared ledger with cadence, label and framework metadata", async t => {
  const file = tempFile(t);
  const schedule = fakeMultiSchedule();
  const now = Date.parse("2026-12-29T12:00:00.000Z");
  let service = createWeeklyReviewService({ file, schedule: () => schedule, now: () => now });
  const started = await service.generate({ cadence: "week", framework: "review", timeZone: "UTC" });
  const taskId = started.started.taskId;
  assert.equal(started.activeRuns.length, 1, "a fresh manual run shows up as generating");

  schedule.histories.set(taskId, [{ messageId: "m-week-man", targetSessionId: "sess-w1", scheduledAt: new Date(now + 3000).toISOString(), deliveredAt: new Date(now + 8000).toISOString() }]);
  const readSession = async () => ({ events: [assistant("# 周报\n\n- 完成 A", now + 9000)] });
  service = createWeeklyReviewService({ file, schedule: () => schedule, readSession, now: () => now + 20000 });
  const view = await service.view();
  assert.equal(view.activeRuns.length, 0, "ready report clears the active run indicator");
  assert.equal(view.history.length, 1);
  assert.equal(view.history[0].cadence, "week");
  assert.equal(view.history[0].framework, "review");
  assert.equal(view.history[0].status, "ready");
  assert.ok(view.history[0].label, "entry carries a display period label");
});

test("computeManualWindow bounds day/week/month/custom ranges to valid focus_week_evidence spans", () => {
  const now = Date.parse("2026-12-29T16:30:00.000Z"); // 2026-12-30 00:30 in Shanghai
  const day = computeManualWindow({ cadence: "day", date: "2026-12-29", timeZone: "Asia/Shanghai" }, now);
  assert.equal(new Date(day.start).toISOString(), "2026-12-28T16:00:00.000Z");
  assert.equal(new Date(day.end).toISOString(), "2026-12-29T16:00:00.000Z");

  const custom = computeManualWindow({ cadence: "custom", startDate: "2026-12-01", endDate: "2026-12-10", timeZone: "Asia/Shanghai" }, now);
  assert.equal(new Date(custom.end - custom.start).toISOString(), new Date(10 * 86400e3).toISOString(), "endDate is inclusive");

  assert.throws(() => computeManualWindow({ cadence: "custom", startDate: "2026-11-01", endDate: "2026-12-10", timeZone: "UTC" }, now), /31 days/, "focus_week_evidence rejects ranges above 31 days");

  const rules = defaultRulesFor({ timeZone: "UTC", sources: ["dsh"] }, null, false);
  assert.equal(ruleTiming(rules.find(r => r.cadence === "day")).kind, "daily");
  assert.equal(ruleTiming(rules.find(r => r.cadence === "month")).kind, "cron");
  assert.equal(cadenceForPeriod({ start: "2026-12-01T00:00:00Z", end: "2026-12-02T00:00:00Z" }), "day");
  assert.equal(cadenceForPeriod({ start: "2026-12-01T00:00:00Z", end: "2026-12-08T00:00:00Z" }), "week");
});
