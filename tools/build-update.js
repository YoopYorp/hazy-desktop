// Builds hazy-desktop-app.json: the self-update bundle the app downloads from a GitHub release.
// Usage: node tools/build-update.js [outDir]
const fs = require("fs");
const path = require("path");

const appDir = path.resolve(process.argv[3] || path.join(__dirname, "..", "app"));
const outDir = process.argv[2] || path.join(__dirname, "..");
const skip = new Set(["node_modules", "package-lock.json"]);
const version = require(path.join(appDir, "package.json")).version;

const files = {};
(function walk(dir, rel) {
  for (const name of fs.readdirSync(dir)) {
    if (skip.has(name) || name === "art.png") continue;
    const full = path.join(dir, name), r = rel ? rel + "/" + name : name;
    if (fs.statSync(full).isDirectory()) walk(full, r);
    else files[r] = fs.readFileSync(full).toString("base64");
  }
})(appDir, "");

const out = path.join(outDir, "hazy-desktop-app.json");
fs.writeFileSync(out, JSON.stringify({ version, files }));
console.log(`wrote ${out}: v${version}, ${Object.keys(files).length} files`);
