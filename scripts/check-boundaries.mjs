import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
async function files(dir) {
  let all = [];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, item.name);
    if (item.isDirectory()) all.push(...(await files(p)));
    else if (/\.(ts|tsx|cjs|mjs|js)$/.test(p)) all.push(p);
  }
  return all;
}
const issues = [];
if (existsSync("apps/web/src")) for (const file of await files("apps/web/src")) {
  const text = await readFile(file, "utf8");
  if (/from\s+['"](?:node:|pg['"]|.*services\/|.*desktop\/)/.test(text))
    issues.push(file + ": prohibited server import");
  if (
    /dangerouslySetInnerHTML|localStorage.*(?:token|secret|password)/i.test(
      text,
    )
  )
    issues.push(file + ": unsafe rendering or credential storage");
}
for (const file of await files("packages/contracts/src")) {
  const text = await readFile(file, "utf8");
  if (/from\s+['"](?:node:|pg['"]|.*services\/)/.test(text))
    issues.push(file + ": contracts must be side-effect free");
}
if (existsSync("apps/desktop")) for (const file of await files("apps/desktop")) {
  const text = await readFile(file, "utf8");
  if (
    /nodeIntegration:\s*true|contextIsolation:\s*false|sandbox:\s*false|webSecurity:\s*false/.test(
      text,
    )
  )
    issues.push(file + ": weakened renderer isolation");
}
import { createRequire } from "node:module";
const ts = createRequire(
  new URL("../apps/zhiheng/package.json", import.meta.url),
)("typescript");
import { resolve, dirname, extname } from "node:path";
const hubFiles = (
  await Promise.all(
    [
      "apps/zhiheng/client",
      "apps/zhiheng/server/modules/assets",
      "services/api/src/hub",
      "packages/hub-contracts/src",
      "packages/hub-core/src",
    ].map(files),
  )
)
  .flat()
  .map((p) => resolve(p));
const all = new Set(hubFiles),
  graph = new Map();
for (const p of hubFiles) {
  const code = await readFile(p, "utf8"),
    imports = ts
      .preProcessFile(code, true, true)
      .importedFiles.map((x) => x.fileName),
    deps = [];
  for (const spec of imports) {
    const normalized = p.replaceAll("\\", "/");
    if (
      normalized.includes("/client/") &&
      (/^(node:|pg$|electron$|@aws-sdk\/)/.test(spec) ||
        /\/(?:server|services)\//.test(spec))
    )
      issues.push(p + ": server capability in renderer");
    if (
      normalized.includes("/packages/hub-") &&
      /^(node:|pg$|electron$|@aws-sdk\/|fastify|@nestjs\/)/.test(spec)
    )
      issues.push(p + ": framework dependency in shared domain");
    if (spec.startsWith(".")) {
      const stem = resolve(dirname(p), spec.replace(/\.js$/, "")),
        file = [
          stem,
          stem + ".ts",
          stem + ".tsx",
          resolve(stem, "index.ts"),
        ].find((s) => all.has(s));
      if (file) deps.push(file);
    }
  }
  graph.set(p, deps);
}
const visited = new Set(),
  stack = new Set();
function walk(p) {
  if (stack.has(p)) {
    issues.push(p + ": circular import");
    return;
  }
  if (visited.has(p)) return;
  stack.add(p);
  for (const dep of graph.get(p) ?? []) walk(dep);
  stack.delete(p);
  visited.add(p);
}
// The old StudyHub contract files contain historical type-only aliases; test the newly introduced graph.
for (const f of hubFiles.filter((p) =>
  /assets-center|modules[\\/]assets|src[\\/]hub|hub-contracts|hub-core/.test(p),
))
  walk(f);

if (issues.length) {
  console.error(issues.join("\n"));
  process.exitCode = 1;
} else console.log("Dependency and renderer boundaries passed");
