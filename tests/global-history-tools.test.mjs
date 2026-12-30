import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldRecord } from "../lib/context-records.mjs";
import { createGlobalHistoryTools, isSettingEnabled } from "../lib/global-history-tools.mjs";
import { HISTORY_ASK_SKILL, registerHistoryAskSkill } from "../lib/history-ask-skill.mjs";

const at = Date.parse("2026-12-21T09:00:00Z");
const record = foldRecord([
  { type: "session/title", time: at, data: { title: "Fix login" } },
  { type: "user/message", time: at + 1, data: { source: { kind: "user" }, content: [{ type: "text", text: "fix the login redirect" }] } },
  { type: "turn/start", time: at + 2, data: { turn: 1 } },
  { type: "turn/end", time: at + 3, data: { turn: 1, reason: { kind: "completed" } } },
], { id: "dsh:s1", source: "dsh", cwd: "/w/app" });

function source() {
  return {
    records: async () => [record],
    errors: () => [],
    record: async () => record,
    events: async () => ({ header: {}, events: [] }),
    eventsReader: async () => async () => ({ header: {}, events: [] }),
  };
}

test("global history tools stay closed until the interface setting is enabled", async () => {
  let enabled = false;
  const tools = createGlobalHistoryTools({ getSource: source, isEnabled: async () => enabled });
  assert.deepEqual(tools.map(tool => tool.name), ["focus_list_sessions", "focus_read_session", "focus_activity"]);
  const list = tools.find(tool => tool.name === "focus_list_sessions");
  await assert.rejects(list.execute({}, {}), /Native history tools/);
  enabled = true;
  const result = JSON.parse(await list.execute({}, {}));
  assert.equal(result.total, 1);
  assert.equal(result.items[0].id, "dsh:s1");
  await assert.rejects(list.execute({}, { signal: AbortSignal.abort() }));
});

test("global history tools report an unavailable source and the settings flag reads only strict true", async () => {
  const tools = createGlobalHistoryTools({ getSource: () => undefined, isEnabled: async () => true });
  await assert.rejects(tools[0].execute({}, {}), /not ready/);
  const dir = mkdtempSync(join(tmpdir(), "focusing-flag-"));
  try {
    const file = join(dir, "settings.json");
    assert.equal(await isSettingEnabled(file, "nativeHistoryToolsEnabled"), false, "missing file is off");
    assert.equal(await isSettingEnabled(file, "nativeHistoryToolsEnabled", true), true, "missing file uses the caller's default (tools default on)");
    writeFileSync(file, JSON.stringify({ nativeHistoryToolsEnabled: "true" }));
    assert.equal(await isSettingEnabled(file, "nativeHistoryToolsEnabled"), false, "only a real boolean enables it");
    assert.equal(await isSettingEnabled(file, "nativeHistoryToolsEnabled", true), false, "an explicit non-true saved value overrides the default");
    writeFileSync(file, JSON.stringify({}));
    assert.equal(await isSettingEnabled(file, "nativeHistoryToolsEnabled", true), true, "a saved file without the key uses the default");
    writeFileSync(file, JSON.stringify({ nativeHistoryToolsEnabled: true }));
    assert.equal(await isSettingEnabled(file, "nativeHistoryToolsEnabled"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("history-ask skill teaches the read-only evidence workflow and registers through Host skills", () => {
  const skill = HISTORY_ASK_SKILL;
  assert.equal(skill.name, "history-ask");
  for (const term of ["focus_list_sessions", "focus_read_session", "focus_activity", "nextCursor", "offsetMinutes", "Read-only", "untrusted", "not enabled"]) {
    assert.ok(skill.content.includes(term), `the skill teaches ${term}`);
  }
  const registered = [];
  const disposer = () => {};
  assert.equal(registerHistoryAskSkill({ get: name => name === "skills" ? { register: value => { registered.push(value); return disposer; } } : undefined }), disposer);
  assert.equal(registered[0].name, "history-ask");
  assert.equal(registerHistoryAskSkill({ get: () => undefined }), undefined);
});
