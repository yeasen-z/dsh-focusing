// Regression for duplicate client dictionary keys: a later `wb_scope` overwrote
// the Ask conversation-scope label with the report range label.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");

test("conversation scope and report range use distinct dictionary keys", () => {
  assert.equal((source.match(/[,{\s]wb_scope:'/g) ?? []).length, 2, "wb_scope is defined once per language");
  assert.equal((source.match(/[,{\s]wb_reportScope:'/g) ?? []).length, 2, "wb_reportScope is defined once per language");
  assert.match(source, /t\('wb_scope'\)/);
  assert.equal((source.match(/t\('wb_reportScope'\)/g) ?? []).length, 3, "both report range selects and the records range group use the report key");
  for (const label of ["交流范围", "Conversation scope"]) assert.ok(source.includes(label));
  for (const label of ["wb_reportScope:'范围'", "wb_reportScope:'Range'"]) assert.ok(source.includes(label));
});
