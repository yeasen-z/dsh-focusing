// Packaging contract: the plugin declares the DSH 0.3.x runtime it was verified
// against, keeps its public entry points, and ships every runtime module.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";

const root = new URL("..", import.meta.url).pathname;
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

test("package engines target the verified DSH 0.3.x line", () => {
  assert.equal(pkg.engines.dsh, ">=0.3.0-rc.5 <0.4.0");
});

test("public entry points stay stable and every lib module ships", () => {
  assert.equal(pkg.exports["."], "./lib/index.mjs");
  assert.equal(pkg.exports["./client"], "./lib/client.js");
  assert.equal(pkg.exports["./icon"], "./icon.svg");
  assert.ok(pkg.files.includes("lib/*.mjs"));
  assert.ok(pkg.files.includes("lib/client.js"));
  assert.ok(pkg.files.includes("scripts/*.mjs"));
  assert.equal(pkg.dsh.client.platform, "web");
  assert.equal(pkg.dsh.client.immediately, true);
  assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml");
});

test("the check script syntax-checks every runtime module", () => {
  const modules = readdirSync(join(root, "lib")).filter(name => name.endsWith(".mjs"));
  assert.ok(modules.length > 10);
  for (const name of modules) execFileSync(process.execPath, ["--check", join(root, "lib", name)], { stdio: "pipe" });
  execFileSync(process.execPath, ["--check", join(root, "lib", "client.js")], { stdio: "pipe" });
  execFileSync(process.execPath, [join(root, "scripts", "check-syntax.mjs")], { stdio: "pipe" });
});

test("history advisor preset uses the native registry package installed by DSH", async () => {
  const patch = await readFile(join(root, "cordis.patch.yml"), "utf8");
  assert.match(patch, /@deepseek-ai\/dsh-tool-registry-native/);
  assert.doesNotMatch(patch, /@deepseek-ai\/dsh-tool-executor-native/);
});
