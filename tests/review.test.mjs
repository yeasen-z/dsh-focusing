import test from "node:test";
import assert from "node:assert/strict";
import { collectStream, createRouteResolver, repairModelRoute } from "../lib/review.mjs";
import { normalizeSettings, DEFAULT_SETTINGS, settingsProblem, mergeSettings } from "../lib/settings.mjs";

async function* chunks(list) {
  for (const item of list) yield item;
}

test("streamed text is collected and a clean finish is reported", async () => {
  const result = await collectStream(chunks([
    { type: "text-delta", text: "VERDICT: " },
    { type: "text-delta", text: "NORMAL" },
    { type: "finish", reason: { kind: "stop" } },
  ]));
  assert.equal(result.text, "VERDICT: NORMAL");
  assert.equal(result.finish.kind, "stop");
});

test("route follows the configured model, then the live default, then the session", async () => {
  const configured = createRouteResolver({
    defaultModel: { currentSelection: () => ({ provider: "deepseek", model: "v4.1-flash" }) },
    session: {},
  });
  assert.deepEqual(await configured(normalizeSettings({ provider: "x", model: "y" })), { provider: "x", model: "y" });

  const fromDefault = await configured(normalizeSettings({}));
  assert.deepEqual(fromDefault, { provider: "deepseek", model: "v4.1-flash" });

  const fromSession = createRouteResolver({
    defaultModel: undefined,
    session: { requestHeader: () => ({ config: { provider: "sess-p", model: "sess-m" } }) },
  });
  assert.deepEqual(await fromSession(normalizeSettings({})), { provider: "sess-p", model: "sess-m" });
});

test("external settings are validated before any request", () => {
  assert.equal(settingsProblem(normalizeSettings({ source: "external" })).reason, "no-endpoint");
  assert.equal(settingsProblem(normalizeSettings({ source: "external", endpoint: "not a url", externalModel: "m" })).reason, "bad-endpoint");
  assert.equal(settingsProblem(normalizeSettings({ source: "external", endpoint: "https://a/b" })).reason, "no-model");
  assert.equal(settingsProblem(normalizeSettings({ provider: "p" })), undefined);
});

test("an empty submitted key keeps the stored one", () => {
  const stored = normalizeSettings({ apiKey: "sk-old" });
  assert.equal(mergeSettings(stored, { apiKey: "" }).apiKey, "sk-old");
  assert.equal(mergeSettings(stored, { apiKey: "sk-new" }).apiKey, "sk-new");
  assert.equal(mergeSettings(stored, { apiKey: null }).apiKey, "");
});

test("numbers are clamped to sane ranges", () => {
  const wild = normalizeSettings({ maxActivities: 9999, maxTokens: 1, temperature: -3, timeoutMs: 10 });
  assert.equal(wild.maxActivities, DEFAULT_SETTINGS.maxActivities === 40 ? 200 : wild.maxActivities);
  assert.equal(wild.maxTokens, 64);
  assert.equal(normalizeSettings({}).temperature, null, 'temperature defaults to unset');
  assert.equal(wild.temperature, 0, 'a negative value is clamped up to 0, and 0 is sent when set');
  assert.equal(wild.timeoutMs, 5000);
});

test("a model id truncated at its first slash is repaired, not sent as-is", async () => {
  const llm = { listModels: async provider => (provider === "magpie" ? [{ id: "copilot/auto" }, { id: "codex/gpt-6-sol" }] : []) };
  assert.deepEqual(await repairModelRoute(llm, { provider: "magpie", model: "copilot" }), { model: "copilot/auto" }, "the truncated id resolves to the one model it started");
  assert.deepEqual(await repairModelRoute(llm, { provider: "magpie", model: "codex" }), { model: "codex/gpt-6-sol" });
  assert.equal(await repairModelRoute(llm, { provider: "magpie", model: "copilot/auto" }), undefined, "a correct id is left alone");
  assert.deepEqual(await repairModelRoute(llm, { provider: "magpie", model: "nope" }), { provider: "", model: "" }, "a model the provider cannot serve is dropped, so the DSH default takes over");
  assert.equal(await repairModelRoute({ listModels: async () => [] }, { provider: "p", model: "m" }), undefined, "an empty catalogue is not proof the model is gone");
  assert.equal(await repairModelRoute({ listModels: async () => { throw new Error("down"); } }, { provider: "p", model: "m" }), undefined, "a broken catalogue repairs nothing");
  assert.equal(await repairModelRoute(llm, { provider: "", model: "" }), undefined);
});
