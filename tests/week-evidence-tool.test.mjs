import test from "node:test";
import assert from "node:assert/strict";
import { foldRecord } from "../lib/context-records.mjs";
import { createWeekEvidenceTool } from "../lib/week-evidence-tool.mjs";

const at = iso => Date.parse(iso);
const event = (type, time, data) => ({ type, time, data });
const user = (time, text) => event("user/message", time, { source: { kind: "user" }, content: [{ type: "text", text }] });
const start = (time, turn) => event("turn/start", time, { turn });
const end = (time, turn) => event("turn/end", time, { turn, reason: { kind: "completed" } });
const call = (time, turn, callId, name, args) => event("tool/call", time, { turn, callId, name, arguments: JSON.stringify(args) });

function makeRecord(id, source, cwd, day, title) {
  const t = at(day);
  const events = [
    event("session/title", t, { title }),
    user(t + 1, `work on ${title}`),
    start(t + 2, 1),
    call(t + 3, 1, "c1", "edit", { path: `${cwd}/src/${id}.js` }),
    call(t + 4, 1, "c2", "bash", { command: "npm test" }),
    end(t + 5, 1),
  ];
  return foldRecord(events, { id, source, cwd });
}

function fixture() {
  const records = [
    makeRecord("dsh:s1", "dsh", "/w/app", "2026-12-21T09:00:00+08:00", "Fix importer"),
    makeRecord("codex:c1", "codex", "/w/app", "2026-12-21T10:00:00+08:00", "Build app"),
    makeRecord("claude:l1", "claude", "/w/other", "2026-12-21T11:00:00+08:00", "Write docs"),
  ];
  return { records: async () => records, errors: () => [] };
}

test("week evidence tool exposes a host-compatible read-only definition and returns bounded JSON", async () => {
  const tool = createWeekEvidenceTool(fixture());
  assert.equal(tool.name, "focus_week_evidence");
  assert.equal(tool.parameters.additionalProperties, false);
  assert.deepEqual(tool.parameters.properties.sources.items.enum, ["dsh", "codex", "claude"]);
  const supported = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "description"]);
  const check = schema => {
    for (const key of Object.keys(schema)) assert.ok(supported.has(key), key);
    for (const child of Object.values(schema.properties ?? {})) check(child);
    if (schema.items) check(schema.items);
  };
  check(tool.parameters);
  const text = await tool.execute({ week: "2026-W52", timeZone: "Asia/Shanghai" }, {});
  assert.ok(text.length <= 12000);
  const pack = JSON.parse(text);
  assert.equal(pack.period.week, "2026-W52");
  assert.deepEqual(pack.projects.flatMap(project => project.sessions.map(session => session.id)).sort(), ["claude:l1", "codex:c1", "dsh:s1"]);
  assert.equal(tool.output.render({}, text)[0].text, text);
  const utc = JSON.parse(await tool.execute({ week: "2026-W52" }, {}));
  assert.equal(utc.period.timeZone, "UTC");
  await assert.rejects(tool.execute({ week: "2026-W52" }, { signal: AbortSignal.abort() }));
});

test("week evidence tool enforces bound window, sources, workspace and project tags", async () => {
  const bound = {
    start: Date.parse("2026-12-21T00:00:00Z"), end: Date.parse("2026-12-22T00:00:00Z"),
    tags: ["source:dsh", "workspace:/w/app", "project:app"],
  };
  const tool = createWeekEvidenceTool(fixture(), { bound });
  await assert.rejects(tool.execute({ week: "2026-W52", timeZone: "UTC" }, {}), /outside the window/);
  const allowed = JSON.parse(await tool.execute({ start: "2026-12-21T00:00:00Z", end: "2026-12-22T00:00:00Z", timeZone: "UTC" }, {}));
  assert.deepEqual(allowed.projects.flatMap(project => project.sessions.map(session => session.id)), ["dsh:s1"], "default sources/workspace/project are narrowed by bound tags");
  assert.equal(allowed.projects[0].cwd, "/w/app");
  await assert.rejects(tool.execute({ start: "2026-12-21T00:00:00Z", end: "2026-12-22T00:00:00Z", sources: ["codex"] }, {}), /outside this conversation scope/);
  await assert.rejects(tool.execute({ start: "2026-12-21T00:00:00Z", end: "2026-12-22T00:00:00Z", cwd: "/w/other" }, {}), /outside this conversation scope/);
  await assert.rejects(tool.execute({ start: "2026-12-21T00:00:00Z", end: "2026-12-22T00:00:00Z", project: "other" }, {}), /outside this conversation scope/);
});

test("week evidence tool refuses an oversized result and honors excluded sessions", async () => {
  const small = createWeekEvidenceTool(fixture(), { resultLimit: 120 });
  await assert.rejects(small.execute({ week: "2026-W52", timeZone: "Asia/Shanghai" }, {}), /too large.*cwd.*project/);
  const excluding = createWeekEvidenceTool(fixture(), { excludedSessions: async () => new Set(["dsh:s1", "codex:c1", "claude:l1"]) });
  const pack = JSON.parse(await excluding.execute({ week: "2026-W52", timeZone: "Asia/Shanghai" }, {}));
  assert.equal(pack.stats.sessions, 0);
  assert.deepEqual(pack.projects, []);
});

test("a dynamic weekly scope gates the global tool until a weekly task is configured", async () => {
  let active = null;
  const tool = createWeekEvidenceTool(fixture(), { scope: async () => active });
  await assert.rejects(tool.execute({ week: "2026-W52", timeZone: "Asia/Shanghai" }, {}), /not configured/);
  active = { start: 0, end: null, tags: ["source:codex", "workspace:/w/app"] };
  const pack = JSON.parse(await tool.execute({ week: "2026-W52", timeZone: "Asia/Shanghai" }, {}));
  assert.deepEqual(pack.projects.flatMap(project => project.sessions.map(session => session.id)), ["codex:c1"]);
  await assert.rejects(tool.execute({ week: "2026-W52", timeZone: "Asia/Shanghai", cwd: "/w/other" }, {}), /outside this conversation scope/);
});

test("an optional context provider attaches the previous saved review to the pack", async () => {
  let seen = null;
  const tool = createWeekEvidenceTool(fixture(), {
    context: async (args, pack) => { seen = { args, week: pack.period.week }; return { week: "2026-W51", nextPriorities: ["finish tests"], carryOver: [] }; },
  });
  const pack = JSON.parse(await tool.execute({ week: "2026-W52", timeZone: "Asia/Shanghai" }, {}));
  assert.deepEqual(seen, { args: { week: "2026-W52", timeZone: "Asia/Shanghai" }, week: "2026-W52" });
  assert.deepEqual(pack.previousReview, { week: "2026-W51", nextPriorities: ["finish tests"], carryOver: [] });
  const without = createWeekEvidenceTool(fixture(), { context: async () => null });
  const plain = JSON.parse(await without.execute({ week: "2026-W52", timeZone: "Asia/Shanghai" }, {}));
  assert.equal("previousReview" in plain, false);
});
