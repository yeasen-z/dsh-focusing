import test from "node:test";
import assert from "node:assert/strict";
import { foldRecord } from "../lib/context-records.mjs";
import { createWeekEvidence, isoWeekRange } from "../lib/week-evidence.mjs";

const at = iso => Date.parse(iso);
const event = (type, time, data) => ({ type, time, data });
const user = (time, text) => event("user/message", time, { source: { kind: "user" }, content: [{ type: "text", text }] });
const reply = (time, turn, text) => event("assistant/message", time, { turn, message: { content: [{ type: "text", text }] } });
const call = (time, turn, callId, name, args) => event("tool/call", time, { turn, callId, name, arguments: name === "apply_patch" ? args.patch : JSON.stringify(args) });
const result = (time, turn, callId, text) => event("tool/result", time, { turn, message: { toolCallId: callId, content: [{ type: "text", text }] } });
const start = (time, turn) => event("turn/start", time, { turn });
const end = (time, turn, kind = "completed") => event("turn/end", time, { turn, reason: { kind } });

function record(id, source, cwd, events, title = "") {
  const titled = title ? [event("session/title", events[0]?.time ?? 0, { title }), ...events] : events;
  return foldRecord(titled, { id, source, cwd, createdAt: events[0]?.time ?? null });
}

const week = "2026-W52"; // Monday 2026-12-21 .. Monday 2026-12-28, Asia/Shanghai
const previousWeek = "2026-W51";

function fixture() {
  const records = [
    record("dsh:s1", "dsh", "/w/app", [
      // Previous week's unfinished turn is later continued in the target week.
      user(at("2026-12-18T09:00:00+08:00"), "ship the importer"),
      start(at("2026-12-18T09:00:01+08:00"), 1),
      reply(at("2026-12-18T09:01:00+08:00"), 1, "Still working on the importer."),
      user(at("2026-12-21T09:00:00+08:00"), "finish importer tests"),
      start(at("2026-12-21T09:00:01+08:00"), 2),
      call(at("2026-12-21T09:00:02+08:00"), 2, "c1", "edit", { path: "/w/app/src/a.js" }),
      result(at("2026-12-21T09:00:03+08:00"), 2, "c1", "ok"),
      call(at("2026-12-21T09:00:04+08:00"), 2, "c2", "bash", { command: "npm test" }),
      result(at("2026-12-21T09:00:05+08:00"), 2, "c2", "[exit code: 0]"),
      reply(at("2026-12-21T09:01:00+08:00"), 2, "Importer tests pass."),
      end(at("2026-12-21T09:01:02+08:00"), 2),
      event("todo/write", at("2026-12-21T09:01:03+08:00"), { todos: [{ content: "ship docs", status: "pending" }, { content: "merge PR", status: "completed" }] }),
    ], "Finish importer"),
    record("codex:c1", "codex", "/w/app", [
      user(at("2026-12-22T10:00:00+08:00"), "build release"),
      start(at("2026-12-22T10:00:01+08:00"), 1),
      call(at("2026-12-22T10:00:02+08:00"), 1, "c1", "apply_patch", { patch: "*** Update File: /w/app/src/b.js\n" }),
      call(at("2026-12-22T10:00:03+08:00"), 1, "c2", "bash", { command: "npm run build" }),
      result(at("2026-12-22T10:00:04+08:00"), 1, "c2", "Process exited with code 1"),
      reply(at("2026-12-22T10:00:05+08:00"), 1, "Build fails on missing asset."),
      // No turn/end: this session is unfinished in the target week.
    ], "Build release"),
    record("claude:l1", "claude", "/w/other", [
      user(at("2026-12-23T11:00:00+08:00"), "write docs"),
      start(at("2026-12-23T11:00:01+08:00"), 1),
      call(at("2026-12-23T11:00:02+08:00"), 1, "c1", "write", { file_path: "/w/other/docs/readme.md" }),
      reply(at("2026-12-23T11:00:03+08:00"), 1, "Docs written."),
      end(at("2026-12-23T11:00:04+08:00"), 1),
    ], "Write docs"),
    record("claude:old", "claude", "/w/legacy", [
      user(at("2026-12-17T11:00:00+08:00"), "old migration"),
      start(at("2026-12-17T11:00:01+08:00"), 1),
      reply(at("2026-12-17T11:00:02+08:00"), 1, "Started migration."),
    ], "Old migration"),
    record("dsh:child", "dsh", "/w/app", [
      user(at("2026-12-21T09:00:00+08:00"), "child task"),
      start(at("2026-12-21T09:00:01+08:00"), 1),
      end(at("2026-12-21T09:00:02+08:00"), 1),
    ], "Child"),
  ];
  records[4].origin = "subagent";
  let errors = [];
  const source = { records: async () => records, errors: () => errors };
  return { source, setErrors: next => { errors = next; } };
}

test("ISO week ranges are computed in the requested IANA time zone", () => {
  const range = isoWeekRange("2026-W52", "Asia/Shanghai");
  assert.equal(range.week, "2026-W52");
  assert.equal(new Date(range.start).toISOString(), "2026-12-20T16:00:00.000Z");
  assert.equal(new Date(range.end).toISOString(), "2026-12-27T16:00:00.000Z");
  const ny = isoWeekRange("2026-W52", "America/New_York");
  assert.equal(new Date(ny.start).toISOString(), "2026-12-21T05:00:00.000Z");
  assert.throws(() => isoWeekRange("2025-W53", "UTC"), /Invalid ISO week|invalid/i);
  assert.throws(() => isoWeekRange("2026-W00", "UTC"), /Invalid ISO week|invalid/i);
  assert.throws(() => isoWeekRange("2026-W52", "Mars/Olympus"), /time zone|timeZone/i);
});

test("week evidence returns deterministic facts grouped by workspace, with coverage and carry-over", async () => {
  const { source } = fixture();
  const evidence = createWeekEvidence({ source });
  const result = await evidence({ week, timeZone: "Asia/Shanghai" });
  assert.equal(result.period.week, week);
  assert.equal(result.period.timeZone, "Asia/Shanghai");
  assert.equal(new Date(result.period.start).toISOString(), "2026-12-20T16:00:00.000Z");
  assert.equal(Date.parse(result.period.end), isoWeekRange(week, "Asia/Shanghai").end);
  assert.equal(result.coverage.complete, true);
  assert.equal(result.truncated, false);
  assert.equal(result.stats.sessions, 3);
  assert.equal(result.stats.projects, 2);
  assert.equal(result.stats.calls, 5);
  assert.equal(result.stats.failed, 1);
  assert.deepEqual(result.projects.map(project => project.name), ["app", "other"]);

  const app = result.projects[0];
  assert.equal(app.id, "workspace:/w/app");
  assert.deepEqual(app.sessions.map(session => session.id), ["codex:c1", "dsh:s1"]);
  assert.deepEqual(app.facts.filesChanged, ["/w/app/src/a.js", "/w/app/src/b.js"]);
  assert.deepEqual(app.facts.commandsRun, ["npm run build", "npm test"]);
  assert.deepEqual(app.facts.verificationCommands, ["npm run build", "npm test"]);
  assert.equal(app.facts.failedCalls, 1);
  assert.equal(app.facts.unfinishedSessions, 1);
  assert.deepEqual(app.facts.openTodos, ["ship docs"]);
  assert.deepEqual(app.citations.map(citation => citation.sessionId), ["codex:c1", "dsh:s1"]);

  const other = result.projects[1];
  assert.equal(other.id, "workspace:/w/other");
  assert.deepEqual(other.sessions.map(session => session.id), ["claude:l1"]);
  assert.deepEqual(other.facts.filesChanged, ["/w/other/docs/readme.md"]);
  assert.equal(other.facts.failedCalls, 0);

  assert.equal(result.carryOver.length, 2);
  const carried = Object.fromEntries(result.carryOver.map(item => [item.text, item]));
  assert.equal(carried["Finish importer"].status, "progress");
  assert.equal(carried["Finish importer"].fromWeek, previousWeek);
  assert.equal(carried["Old migration"].status, "unknown");
  assert.equal(carried["Old migration"].citations[0].sessionId, "claude:old");
  assert.equal(result.carryOver.some(item => item.text === "Child"), false, "subagent sessions are excluded");
});

test("week evidence honors source/workspace filters and reports partial coverage without hiding data", async () => {
  const { source, setErrors } = fixture();
  setErrors(["claude: source unavailable"]);
  const evidence = createWeekEvidence({ source });
  const result = await evidence({ week, timeZone: "Asia/Shanghai", cwd: "/w/app", sources: ["dsh"] });
  assert.deepEqual(result.projects.map(project => project.id), ["workspace:/w/app"]);
  assert.deepEqual(result.projects[0].sessions.map(session => session.id), ["dsh:s1"]);
  assert.equal(result.coverage.complete, false);
  assert.match(result.coverage.warnings.join(" "), /claude: source unavailable/);
  assert.equal(result.stats.sessions, 1);
});

test("week evidence accepts explicit start/end and rejects ambiguous or oversized input", async () => {
  const { source } = fixture();
  const evidence = createWeekEvidence({ source });
  const explicit = await evidence({
    start: "2026-12-21T00:00:00+08:00", end: "2026-12-22T00:00:00+08:00", timeZone: "Asia/Shanghai",
  });
  assert.equal(explicit.period.week, null);
  assert.deepEqual(explicit.projects.flatMap(project => project.sessions.map(session => session.id)), ["dsh:s1"]);
  await assert.rejects(evidence({ week, timeZone: "Asia/Shanghai", start: "2026-12-21T00:00:00Z" }), /week.*start|start.*week|either/i);
  await assert.rejects(evidence({ start: "2026-12-21T00:00:00", end: "2026-12-22T00:00:00Z", timeZone: "UTC" }), /explicit timezone|ISO/i);
  await assert.rejects(evidence({ start: "2026-12-22T00:00:00Z", end: "2026-12-21T00:00:00Z", timeZone: "UTC" }), /after|end/i);
  await assert.rejects(evidence({ start: "2026-11-01T00:00:00Z", end: "2026-12-21T00:00:00Z", timeZone: "UTC" }), /31|span|large/i);
  await assert.rejects(evidence({ week, timeZone: "Asia/Shanghai", sources: ["nope"] }), /source/i);
});
