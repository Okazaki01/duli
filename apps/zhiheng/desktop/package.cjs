// The pinned NSIS compiler cannot read >260-character include paths.
// Copy its templates to a shorter project-local build path; do not change OS settings.
const { createRequire } = require("node:module");
const { cpSync, mkdirSync } = require("node:fs");
const { resolve, join } = require("node:path");
const root = resolve(__dirname, "..");
const builderRequire = createRequire(
  require.resolve("electron-builder/package.json"),
);
const libraryRequire = createRequire(
  builderRequire.resolve("app-builder-lib/package.json"),
);
const manager = libraryRequire("./out/util/pathManager.js");
const templates = resolve(root, ".desktop", "templates");
mkdirSync(templates, { recursive: true });
cpSync(manager.getTemplatePath(""), templates, { recursive: true });
manager.getTemplatePath = (file) => join(templates, file);
const { build, Platform } = require("electron-builder");
process.chdir(root);
build({
  projectDir: root,
  targets: Platform.WINDOWS.createTarget(["nsis", "portable"]),
  config:resolve(root,'electron-builder.yml'),
  publish: "never",
}).then(() => import('./release-manifest.mjs')).catch((error) => {
  console.error(error);
  process.exit(1);
});
