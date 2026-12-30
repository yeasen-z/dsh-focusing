// Syntax-check every shipped runtime module without requiring external tools.
// Uses the current Node executable so CI and local runs behave identically.
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const targets = [
  ...readdirSync(join(root, "lib")).filter(name => name.endsWith(".mjs")).sort().map(name => join("lib", name)),
  join("lib", "client.js"),
];
for (const target of targets) {
  execFileSync(process.execPath, ["--check", join(root, target)], { stdio: "inherit" });
}
console.log(`syntax ok: ${targets.length} files`);
