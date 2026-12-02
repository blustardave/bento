// Stamp one version into every place the app reads it from:
//   node scripts/set-version.mjs 0.1.123
// tauri.conf.json (the installers and the updater), Cargo.toml (the Rust
// side) and package.json (the page). Used by the release workflow.
import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
  console.error(`Expected a version like 0.1.123, got "${version ?? ""}"`);
  process.exit(1);
}

const json = (file, set) => {
  const data = JSON.parse(readFileSync(file, "utf8"));
  set(data);
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
};
json("src-tauri/tauri.conf.json", (c) => { c.version = version; });
json("package.json", (p) => { p.version = version; });

// Only the [package] section's version line, not a dependency's.
const cargo = "src-tauri/Cargo.toml";
const text = readFileSync(cargo, "utf8");
const next = text.replace(/(\[package\][^[]*?\nversion\s*=\s*)"[^"]*"/, `$1"${version}"`);
if (next === text && !text.includes(`version = "${version}"`)) {
  console.error(`Couldn't find the [package] version in ${cargo}`);
  process.exit(1);
}
writeFileSync(cargo, next);
console.log(`Version set to ${version}`);
