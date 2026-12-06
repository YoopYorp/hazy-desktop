// Hazy Desktop entry point. Starts the newest copy of the app code: the one that
// shipped with the app, or a newer one the built-in updater downloaded into
// %APPDATA%\Hazy Desktop\app-update\<version>. If a downloaded version fails to
// start, it falls back to the bundled one.
const path = require("path");
const fs = require("fs");
const Module = require("module");
const { app } = require("electron");

const parts = (v) => String(v || "0").replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
const newer = (a, b) => { const x = parts(a), y = parts(b); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };

const bundledVersion = require("./package.json").version;
const updateBase = path.join(app.getPath("userData"), "app-update");

// downloaded updates don't carry node_modules: resolve them from the bundled copy
process.env.NODE_PATH = path.join(__dirname, "node_modules") + (process.env.NODE_PATH ? path.delimiter + process.env.NODE_PATH : "");
Module._initPaths();

let dir = __dirname;
try {
  const current = JSON.parse(fs.readFileSync(path.join(updateBase, "current.json"), "utf8")).version;
  const candidate = path.join(updateBase, current);
  if (newer(current, bundledVersion) && fs.existsSync(path.join(candidate, "main.js"))) dir = candidate;
} catch (e) { /* no downloaded update */ }

global.HAZY_BUNDLED_DIR = __dirname;

try {
  require(path.join(dir, "main.js"));
} catch (e) {
  if (dir === __dirname) throw e;
  console.error("Downloaded update failed to start, using the bundled version:", e);
  try { fs.writeFileSync(path.join(updateBase, "current.json"), JSON.stringify({ version: bundledVersion, failed: path.basename(dir) })); } catch (e2) {}
  require(path.join(__dirname, "main.js"));
}
