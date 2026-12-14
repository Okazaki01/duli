const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const root = path.resolve(__dirname, "..");
const visited = new Set();
const notices = [];
function locate(name, req) {
  try {
    return req.resolve(name + "/package.json");
  } catch {}
  let dir = path.dirname(req.resolve(name));
  while (dir !== path.dirname(dir)) {
    const file = path.join(dir, "package.json");
    if (
      fs.existsSync(file) &&
      JSON.parse(fs.readFileSync(file, "utf8")).name === name
    )
      return file;
    dir = path.dirname(dir);
  }
  throw new Error("Cannot find license metadata for " + name);
}
function visit(name, req) {
  const file = locate(name, req),
    dir = path.dirname(file);
  if (visited.has(dir)) return;
  visited.add(dir);
  const meta = JSON.parse(fs.readFileSync(file, "utf8"));
  const licenses = fs
    .readdirSync(dir)
    .filter(
      (n) =>
        /^(license|licence|copying)(\.|$)/i.test(n) &&
        fs.statSync(path.join(dir, n)).isFile(),
    );
  notices.push(
    `${meta.name} ${meta.version}\nDeclared license: ${typeof meta.license === "string" ? meta.license : JSON.stringify(meta.license)}\n` +
      licenses
        .map((n) => fs.readFileSync(path.join(dir, n), "utf8"))
        .join("\n"),
  );
  const nested = createRequire(file);
  for (const dep of Object.keys(meta.dependencies ?? {})) visit(dep, nested);
}
const project = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
);
for (const name of Object.keys(project.dependencies))
  visit(name, createRequire(path.join(root, "package.json")));
const text =
  "Third-party notices for DULI\n\nElectron and Chromium also include their license files in the application distribution.\n\n" +
  notices.join("\n\n" + "=".repeat(72) + "\n\n");
fs.writeFileSync(path.join(root, "THIRD_PARTY_NOTICES.txt"), text, "utf8");
console.log(
  "Collected license notices for " + notices.length + " production packages",
);
