import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { hostname, release as osRelease } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Transform } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";

const workspaceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const taskRoot = join(workspaceRoot, "work", "tasks", "duli-p1516");
const admissionPath = join(taskRoot, "evidence", "environment-admission.json");
const allowedSuites = new Set([
  "p135-schedule", "p135-production", "p136-controls", "p136-termination",
  "p136-supervision", "p136-demo", "p136-recovery-faults", "p137-consistency",
  "p137-effects", "p137-recovery", "p138-checkpoints", "p138-integration",
  "p138-backup", "p139-tools", "p139-identity", "p139-recovery",
  "p1310-events", "p1310-realtime", "p1314-api", "p1314-read-model",
  "p1314-startup-close", "p1312-host-faults", "p1312-boundaries",
  "p1312-retry-races",
]);
const pythonImage = "python@sha256:b18b261e1b4974b4f321451ad5251ded85abb22c2b8b262da527dda1d031ab30";
const seaweedImage = "chrislusf/seaweedfs@sha256:57877e32bb90073b37dc109b438ba66e84fd5ed9ced5f5c04f56444ef243ce59";
const dockerImages = {
  "p136-termination": ["alpine:latest"],
  "p136-supervision": [pythonImage],
  "p136-demo": [pythonImage],
  "p137-effects": [pythonImage],
  "p138-integration": [seaweedImage],
  "p139-tools": [pythonImage],
  "p139-identity": [seaweedImage, pythonImage],
  "p1314-api": [seaweedImage],
};
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const originalSuiteUrl = (path) => pathToFileURL(path).href;
// The fixture creates its own synthetic credentials. Do not pass unrelated
// provider keys, database URLs, NODE_OPTIONS or proxy credentials from the host.
const inheritedKeys = new Set([
  'systemroot','windir','systemdrive','comspec','path','pathext','temp','tmp',
  'appdata','localappdata','userprofile','programdata','programfiles',
  'programfiles(x86)','commonprogramfiles','username','userdomain','computername',
  'number_of_processors','processor_architecture','docker_host','docker_context',
]);
const suiteEnvironment = Object.fromEntries(Object.entries(process.env)
  .filter(([key])=>inheritedKeys.has(key.toLowerCase())));

function redact(line) {
  const text = String(line)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*/gi, "[REDACTED_URL]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]");
  const field = /((?:["']?)[A-Za-z0-9_.-]*(?:password|token|secret|csrf|cookie|authorization|api[_-]?key)[A-Za-z0-9_.-]*(?:["']?)\s*[:=]\s*)/i.exec(text);
  if (!field) return { line: text, continuation: false };
  const remainder = text.slice(field.index + field[0].length);
  const trimmed = remainder.trim();
  let continuation = trimmed.length === 0;
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    let closed = false;
    let escaped = false;
    for (let i = 1; i < trimmed.length; i++) {
      if (escaped) { escaped = false; continue; }
      if (trimmed[i] === "\\") { escaped = true; continue; }
      if (trimmed[i] === quote) { closed = true; break; }
    }
    if (!closed) continuation = true;
  }
  return {
    line: text.slice(0, field.index) + field[0] + "[REDACTED]",
    continuation,
  };
}

async function checkAdmission() {
  let bytes, data;
  try {
    const info = await lstat(admissionPath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) throw new Error();
    bytes = await readFile(admissionPath);
    data = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("ENVIRONMENT_ADMISSION_REQUIRED");
  }
  if (data?.schema !== "duli-p15-environment-admission-v1" || data?.status !== "GRANTED") {
    throw new Error("ENVIRONMENT_ADMISSION_NOT_GRANTED");
  }
  return {
    sha256: digest(bytes),
    schema: data.schema,
    status: data.status,
    authority: typeof data.authority === "string" ? redact(data.authority).line.slice(0, 500) : null,
  };
}

function literalValue(node) {
  if (!node) return null;
  if (node.type === "StringLiteral" || node.type === "Literal") {
    return typeof node.value === "string" ? node.value : null;
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

function unsafeLiteral(value) {
  if (typeof value !== "string") return false;
  const text = value.toLowerCase().replace(/\\/g, "/");
  return (
    /(?:^|\/)(?:finalize|workspace[-_]housekeeping)\.(?:py|ps1|cmd|bat|js|mjs)(?:$|[?#])/i.test(text) ||
    /\b(?:restart-computer|stop-computer|restart-vm|stop-vm)\b/i.test(text) ||
    /\bshutdown(?:\.exe)?\s+[-/](?:r|s|g|h|p)\b/i.test(text) ||
    /(?:^|\/)(?:shutdown|reboot|poweroff|halt)(?:\.exe)?$/i.test(text) ||
    /\b(?:npm|pnpm|yarn)\s+(?:version|publish|dist:win|package:desktop)\b/i.test(text) ||
    /(?:^|\/)(?:软件本体（成品）|electron-builder(?:\.yml|\.yaml|\.json|\.cjs)?)(?:\/|$)/i.test(text)
  );
}

function escapeTemplateText(value) {
  return value.replace(/\\/g, "\\\\")
    .split(String.fromCharCode(96)).join("\\" + String.fromCharCode(96))
    .replace(/\$\{/g, "\\" + String.fromCharCode(36) + "{");
}

function rewriteSource(ast, text, sourcePath, targetPath, runRoot, importOverrides) {
  const edits = [];
  const imports = [];
  const result = {
    importsRewritten: 0,
    historyPathsRewritten: 0,
    noArgFixturesRewritten: 0,
    selfForksRewritten: 0,
    metaUrlsRewritten: 0,
    explicitPullsBlocked: 0,
    implicitPullsDisabled: 0,
    currentBuildEntriesRewritten: 0,
  };
  const historyPattern = /work[\\/]tasks[\\/]duli-p[0-9]+(?=[\\/]|$)/gi;
  const sourceUrl = originalSuiteUrl(sourcePath);
  const sameFileRel = "tests/" + sourcePath.split(/[\\/]/).at(-1);
  const overriddenNodes = new Set();

  function edit(start, end, replacement, description) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) {
      throw new Error("INVALID_SOURCE_EDIT");
    }
    edits.push({ start, end, replacement, description });
  }

  function rewriteImport(specifierNode) {
    const specifier = literalValue(specifierNode);
    if (specifier === null) throw new Error("NONLITERAL_IMPORT_REFUSED");
    imports.push(specifier);
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) return;
    const resolved = new URL(specifier, sourceUrl).href;
    const replacement = importOverrides.get(resolved) || resolved;
    edit(specifierNode.start, specifierNode.end, JSON.stringify(replacement), "relative-import");
    overriddenNodes.add(specifierNode);
    result.importsRewritten++;
  }

  function inSelfFork(node, parent, grandparent) {
    return (
      literalValue(node) === sameFileRel &&
      parent?.type === "CallExpression" &&
      parent.callee?.type === "Identifier" && parent.callee.name === "resolve" &&
      grandparent?.type === "CallExpression" &&
      grandparent.callee?.type === "Identifier" && grandparent.callee.name === "fork" &&
      grandparent.arguments?.[0] === parent
    );
  }

  function staticArgumentStrings(node) {
    if (!node || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap(staticArgumentStrings);
    if (["FunctionExpression", "ArrowFunctionExpression", "FunctionDeclaration"].includes(node.type)) return [];
    const value = literalValue(node);
    if (value !== null) return [value];
    return Object.entries(node)
      .filter(([key]) => !["loc", "extra", "tokens", "comments", "errors"].includes(key))
      .flatMap(([, value]) => staticArgumentStrings(value));
  }

  function walk(node, parent = null, grandparent = null) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child, parent, grandparent);
      return;
    }
    if (!node.type) return;

    if (node.type === "StringLiteral" && unsafeLiteral(node.value)) {
      throw new Error("HIGH_IMPACT_ENTRY_REFUSED");
    }
    if (node.type === "TemplateElement" && unsafeLiteral(node.value?.cooked || node.value?.raw)) {
      throw new Error("HIGH_IMPACT_ENTRY_REFUSED");
    }
    if (node.type === "StringLiteral" && node.value === "pull" && parent?.type === "ArrayExpression") {
      throw new Error("UNREVIEWED_DOCKER_PULL_REFUSED");
    }

    if (node.type === "CallExpression") {
      const name = node.callee?.type === "Identifier" ? node.callee.name : node.callee?.property?.name;
      if (["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync"].includes(name)) {
        const words = staticArgumentStrings(node.arguments).map((value) => value.toLowerCase().replace(/\\/g, "/"));
        if (words.some((value) => /(?:^|\/)(?:npm|npx|pnpm|yarn)(?:\.cmd|\.exe)?$/.test(value)) &&
            words.some((value) => ["version", "publish", "dist:win", "package:desktop"].includes(value))) {
          throw new Error("RELEASE_VERSION_COMMAND_REFUSED");
        }
      }
      if (["writeFile", "writeFileSync", "appendFile", "appendFileSync", "rename", "renameSync", "unlink", "unlinkSync", "rm", "rmSync", "copyFile", "copyFileSync"].includes(name)) {
        const words = staticArgumentStrings(node.arguments).map((value) => value.toLowerCase().replace(/\\/g, "/"));
        if (words.some((value) => /(?:^|\/)(?:package\.json|electron-builder\.(?:yml|yaml|json|cjs))(?:$|[?#])/.test(value))) {
          throw new Error("RELEASE_METADATA_WRITE_REFUSED");
        }
      }
    }

    if (
      node.type === "CallExpression" && node.callee?.type === "Identifier" &&
      node.callee.name === "docker" && node.arguments?.[0]?.type === "ArrayExpression" &&
      literalValue(node.arguments[0].elements?.[0]) === "pull"
    ) {
      edit(node.start, node.end, '(() => { throw new Error("P1315_DOCKER_PULL_DISABLED"); })()', "block-pull");
      result.explicitPullsBlocked++;
      return;
    }

    if (
      node.type === "ImportDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      (node.type === "ExportNamedDeclaration" && node.source)
    ) {
      rewriteImport(node.source);
    } else if (node.type === "ImportExpression") {
      rewriteImport(node.source);
    } else if (node.type === "CallExpression" && node.callee?.type === "Import") {
      if (node.arguments.length !== 1) throw new Error("NONLITERAL_IMPORT_REFUSED");
      rewriteImport(node.arguments[0]);
    }

    if (
      node.type === "MemberExpression" && !node.computed &&
      node.object?.type === "MetaProperty" &&
      node.object.meta?.name === "import" && node.object.property?.name === "meta" &&
      node.property?.name === "url"
    ) {
      edit(node.start, node.end, JSON.stringify(sourceUrl), "original-import-meta-url");
      result.metaUrlsRewritten++;
      return;
    }

    if (
      node.type === "CallExpression" && node.callee?.type === "Identifier" &&
      node.callee.name === "startTaskEnvironment" && node.arguments.length === 0
    ) {
      const open = text.indexOf("(", node.callee.end);
      if (open < 0 || open >= node.end) throw new Error("FIXTURE_CALL_REWRITE_FAILED");
      edit(open + 1, open + 1, JSON.stringify(runRoot), "fixture-default-root");
      result.noArgFixturesRewritten++;
    }

    if (node.type === "ArrayExpression" && node.elements?.length) {
      const action = literalValue(node.elements[0]);
      const targetImage = node.elements.some((item) =>
        [seaweedImage, "alpine:latest"].includes(literalValue(item)));
      const noPull = node.elements.some((item) => literalValue(item) === "--pull=never");
      if ((action === "run" || action === "create") && targetImage && !noPull) {
        edit(node.elements[0].end, node.elements[0].end, ', "--pull=never"', "disable-implicit-pull");
        result.implicitPullsDisabled++;
      }
    }

    if (overriddenNodes.has(node)) return;
    if (node.type === "StringLiteral") {
      if (node.value.startsWith("work/tasks/p1-implementation/cache/server/")) {
        edit(node.start,node.end,JSON.stringify(node.value.replace("work/tasks/p1-implementation/cache/server/","work/tasks/duli-p1516/cache/server/")),"current-api-build");
        result.currentBuildEntriesRewritten++;
      } else if (inSelfFork(node, parent, grandparent)) {
        edit(node.start, node.end, JSON.stringify(targetPath), "self-fork");
        result.selfForksRewritten++;
      } else if (historyPattern.test(node.value)) {
        historyPattern.lastIndex = 0;
        const replacement = node.value.replace(historyPattern, () => runRoot);
        edit(node.start, node.end, JSON.stringify(replacement), "historical-task-root");
        result.historyPathsRewritten++;
      }
      historyPattern.lastIndex = 0;
    } else if (node.type === "TemplateElement") {
      const raw = text.slice(node.start, node.end);
      if (raw !== node.value.raw) throw new Error("TEMPLATE_LITERAL_UNSUPPORTED");
      if (historyPattern.test(raw)) {
        historyPattern.lastIndex = 0;
        const replacement = raw.replace(historyPattern, () => escapeTemplateText(runRoot));
        edit(node.start, node.end, replacement, "historical-template-root");
        result.historyPathsRewritten++;
      }
      historyPattern.lastIndex = 0;
    }

    for (const [key, child] of Object.entries(node)) {
      if (["loc", "extra", "tokens", "comments", "errors", "leadingComments", "trailingComments", "innerComments"].includes(key)) continue;
      if (Array.isArray(child)) {
        for (const item of child) walk(item, node, parent);
      } else if (child && typeof child === "object") {
        walk(child, node, parent);
      }
    }
  }

  walk(ast.program);
  const ascending = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < ascending.length; i++) {
    if (ascending[i - 1].end > ascending[i].start || ascending[i - 1].start === ascending[i].start) {
      throw new Error("OVERLAPPING_SOURCE_EDITS");
    }
  }
  let rewritten = text;
  for (const item of ascending.reverse()) {
    rewritten = rewritten.slice(0, item.start) + item.replacement + rewritten.slice(item.end);
  }
  return { rewritten, result, imports: [...new Set(imports)].sort() };
}

class RedactedLog extends Transform {
  constructor(streamName, noteLine) {
    super();
    this.streamName = streamName;
    this.noteLine = noteLine;
    this.decoder = new StringDecoder("utf8");
    this.pending = "";
    this.discarding = false;
    this.sensitiveContinuation = false;
  }

  emitLine(line) {
    let safe;
    if (this.sensitiveContinuation && line.trim()) {
      safe = "[REDACTED_SENSITIVE_CONTINUATION]";
      this.sensitiveContinuation = false;
    } else {
      const processed = redact(line);
      safe = processed.line;
      if (processed.continuation) this.sensitiveContinuation = true;
    }
    this.noteLine(this.streamName, safe);
    this.push(safe + "\n");
  }

  consume(value, final = false) {
    let data = this.pending + value;
    this.pending = "";
    while (true) {
      if (this.discarding) {
        const end = data.indexOf("\n");
        if (end < 0) return;
        data = data.slice(end + 1);
        this.discarding = false;
      }
      const end = data.indexOf("\n");
      if (end >= 0) {
        const line = data.slice(0, end).replace(/\r$/, "");
        if (line.length > 1024 * 1024) this.emitLine("[REDACTED_OVERSIZED_LINE]");
        else this.emitLine(line);
        data = data.slice(end + 1);
        continue;
      }
      if (data.length > 1024 * 1024) {
        this.emitLine("[REDACTED_OVERSIZED_LINE]");
        this.discarding = true;
        return;
      }
      if (final && data) this.emitLine(data.replace(/\r$/, ""));
      else this.pending = data;
      return;
    }
  }

  _transform(chunk, encoding, callback) {
    try { this.consume(this.decoder.write(chunk)); callback(); }
    catch (error) { callback(error); }
  }

  _flush(callback) {
    try { this.consume(this.decoder.end(), true); callback(); }
    catch (error) { callback(error); }
  }
}

async function captureTool(args) {
  return new Promise((done, reject) => {
    const child = spawn("docker", args, {
      cwd: workspaceRoot,
      env: process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let overflow = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (part) => {
      const remaining = 1024 * 1024 - stdout.length;
      if (part.length > remaining) overflow = true;
      if (remaining > 0) stdout += part.slice(0, remaining);
    });
    child.stderr.resume();
    child.once("error", () => reject(new Error("DOCKER_PREFLIGHT_EXECUTION_FAILED")));
    child.once("close", (code, signal) => {
      if (code !== 0 || signal || overflow) reject(new Error("DOCKER_PREFLIGHT_" + args.slice(0, 2).join("_").toUpperCase() + "_EXIT_" + String(code)));
      else done(stdout.trim());
    });
  });
}

function localDockerEndpoint(endpoint) {
  return /^npipe:\/\/\/\/\.\/pipe\/[^\\/]+$/i.test(endpoint) ||
    /^unix:\/\/\/[^?#]+$/i.test(endpoint);
}

async function inspectDocker(images) {
  let context, endpoint;
  if (process.env.DOCKER_HOST) {
    context = "DOCKER_HOST";
    endpoint = process.env.DOCKER_HOST;
  } else {
    context = await captureTool(["context", "show"]);
    if (!context || /[\r\n]/.test(context)) throw new Error("DOCKER_CONTEXT_INVALID");
    const parsed = JSON.parse(await captureTool(["context", "inspect", context]));
    endpoint = parsed?.[0]?.Endpoints?.docker?.Host;
  }
  if (typeof endpoint !== "string" || !localDockerEndpoint(endpoint)) {
    throw new Error("NONLOCAL_DOCKER_CONTEXT_REFUSED");
  }
  const actualImages = [];
  for (const image of images) {
    const id = await captureTool(["image", "inspect", image, "--format", "{{.Id}}"]);
    if (!/^sha256:[a-f0-9]{64}$/i.test(id)) throw new Error("LOCAL_IMAGE_ID_INVALID");
    actualImages.push({ reference: image, imageId: id });
  }
  return { context: redact(context).line, endpoint, localImages: actualImages };
}

async function packageVersion(packageName) {
  try {
    const value = JSON.parse(await readFile(join(workspaceRoot, "node_modules", packageName, "package.json"), "utf8"));
    return typeof value.version === "string" ? value.version : null;
  } catch { return null; }
}

async function businessSourceStamp() {
  const baseline=JSON.parse(await readFile(join(taskRoot,'evidence/baseline-0.5.4.json'),'utf8'));
  const files=[];
  for(const entry of baseline.files){
    if(!/^(apps\/zhiheng\/(?:server|client|desktop)\/|packages\/|services\/api\/(?:src|migrations)\/|scripts\/|package(?:-lock)?\.json$)/.test(entry.path))continue;
    const bytes=await readFile(join(workspaceRoot,entry.path));
    files.push({path:entry.path,sha256:digest(bytes),bytes:bytes.length});
  }
  return {files,digest:digest(Buffer.from(JSON.stringify(files)))};
}

async function parseFile(parser, path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("SOURCE_FILE_INVALID");
  const bytes = await readFile(path);
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  let ast;
  try { ast = await parser.parse(source, { parser: "babel", filepath: path }); }
  catch { throw new Error("SOURCE_PARSE_FAILED"); }
  if (!ast?.program || (Array.isArray(ast.errors) && ast.errors.length)) throw new Error("SOURCE_PARSE_FAILED");
  return { bytes, source, ast };
}

async function createRunDirectory(runRoot) {
  const taskInfo = await lstat(taskRoot);
  if (!taskInfo.isDirectory() || taskInfo.isSymbolicLink()) throw new Error("TASK_ROOT_INVALID");
  const temporaryBase = join(taskRoot, "tmp");
  try { await mkdir(temporaryBase); } catch (error) { if (error.code !== "EEXIST") throw error; }
  const tmpInfo = await lstat(temporaryBase);
  if (!tmpInfo.isDirectory() || tmpInfo.isSymbolicLink()) throw new Error("TASK_TMP_INVALID");
  await mkdir(runRoot);
  for (const name of ["suite", "logs", "evidence", "tmp"]) await mkdir(join(runRoot, name));
}

async function main() {
  // This check precedes directory creation and every child process, including
  // Docker's read-only local image checks.
  const admission = await checkAdmission();
  const [suite, roundText, ...extra] = process.argv.slice(2);
  if (!allowedSuites.has(suite) || !/^[1-9][0-9]{0,5}$/.test(roundText || "") || extra.length) {
    throw new Error("USAGE: node tests/p1315-legacy-runner.mjs <allowed-suite-basename> <positive-round>");
  }
  const sourcePath = join(workspaceRoot, "tests", suite + ".mjs");
  const uuid = randomUUID();
  const runRoot = join(taskRoot, "tmp", "legacy-" + suite + "-r" + roundText + "-" + uuid);
  const copyPath = join(runRoot, "suite", suite + ".mjs");
  const imports = new Map();
  const fixtureCopies = [];
  const start = new Date().toISOString();
  let original, transformed, copyWritten = false;
  await createRunDirectory(runRoot);
  try {
  const { parsers } = await import("prettier/plugins/babel");
  const parser = parsers?.babel;
  if (!parser?.parse) throw new Error("BABEL_PARSER_REQUIRED");
  original = await parseFile(parser, sourcePath);

  if (suite === "p1314-api") {
    const envOriginalPath = join(workspaceRoot, "tests", "fixtures", "p1312-environment.mjs");
    const s3OriginalPath = join(workspaceRoot, "tests", "fixtures", "r2-s3.mjs");
    const envCopyPath = join(runRoot, "suite", "fixtures", "p1312-environment.mjs");
    const s3CopyPath = join(runRoot, "suite", "fixtures", "r2-s3.mjs");
    imports.set(originalSuiteUrl(envOriginalPath), originalSuiteUrl(envCopyPath));
    const s3Source = await parseFile(parser, s3OriginalPath);
    const s3Rewritten = rewriteSource(s3Source.ast, s3Source.source, s3OriginalPath, s3CopyPath, runRoot, new Map());
    if (s3Rewritten.result.implicitPullsDisabled !== 1) throw new Error("S3_PULL_GUARD_MISSING");
    const envSource = await parseFile(parser, envOriginalPath);
    const envImports = new Map([[originalSuiteUrl(s3OriginalPath), originalSuiteUrl(s3CopyPath)]]);
    const envRewritten = rewriteSource(envSource.ast, envSource.source, envOriginalPath, envCopyPath, runRoot, envImports);
    fixtureCopies.push(
      { sourcePath: s3OriginalPath, copyPath: s3CopyPath, source: s3Source, transformed: s3Rewritten },
      { sourcePath: envOriginalPath, copyPath: envCopyPath, source: envSource, transformed: envRewritten },
    );
  }

  transformed = rewriteSource(original.ast, original.source, sourcePath, copyPath, runRoot, imports);
  if (/\b(?:docker|runIsolatedProbe|startTaskEnvironment)\b|["']--sandbox["']/i.test(original.source) &&
      !Object.hasOwn(dockerImages, suite)) {
    throw new Error("DOCKER_SUITE_PROFILE_UNREVIEWED");
  }
  if (["p136-controls", "p136-recovery-faults"].includes(suite) && transformed.result.selfForksRewritten !== 1) {
    throw new Error("SELF_FORK_REWRITE_REQUIRED");
  }
  if (suite === "p136-termination" &&
      (transformed.result.explicitPullsBlocked !== 1 || transformed.result.implicitPullsDisabled !== 1)) {
    throw new Error("DOCKER_PULL_GUARD_MISSING");
  }
  if (["p138-integration", "p139-identity"].includes(suite) && transformed.result.implicitPullsDisabled !== 1) {
    throw new Error("DOCKER_PULL_GUARD_MISSING");
  }
  if (fixtureCopies.length) await mkdir(join(runRoot, "suite", "fixtures"));
  await writeFile(copyPath, transformed.rewritten, { encoding: "utf8", flag: "wx" });
  copyWritten = true;
  for (const fixture of fixtureCopies) {
    await writeFile(fixture.copyPath, fixture.transformed.rewritten, { encoding: "utf8", flag: "wx" });
  }
  } catch (error) {
    const line = redact(String(error?.message || error)).line.slice(0, 2000);
    const stdoutLog = join(runRoot, "logs", "stdout.log");
    const stderrLog = join(runRoot, "logs", "stderr.log");
    await writeFile(stdoutLog, "", { encoding: "utf8", flag: "wx" });
    await writeFile(stderrLog, line + "\n", { encoding: "utf8", flag: "wx" });
    const receipt = {
      schema: "duli-p15-legacy-regression-run-v1", runId: uuid, suite,
      round: Number(roundText), startedAt: start, endedAt: new Date().toISOString(),
      admission, platform: { os: process.platform, architecture: process.arch,
        osRelease: osRelease(), nodeVersion: process.version,
        hostnameSha256: digest(hostname()), authority: "admitted-host-legacy-regression" },
      source: { path: sourcePath, sha256: original ? digest(original.bytes) : null,
        copyPath: copyWritten ? copyPath : null,
        copySha256: copyWritten ? digest(Buffer.from(transformed.rewritten, "utf8")) : null },
      command: { executable: process.execPath, args: ["--import", "tsx", copyPath], cwd: workspaceRoot },
      dependencies: null, stdoutLog, stderrLog, exitCode: null, signal: null,
      firstFailure: { stream: "runner", line }, suiteSpawned: false,
      scope: "Single legacy regression attempt only; not P15 case, repetition, environment or stage acceptance.",
    };
    await writeFile(join(runRoot, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    process.stdout.write(JSON.stringify({ suite, round: Number(roundText), runRoot, exitCode: null,
      firstFailure: receipt.firstFailure, scope: "legacy-regression-only" }) + "\n");
    process.exitCode = 1;
    return;
  }
  const logs = { stdout: join(runRoot, "logs", "stdout.log"), stderr: join(runRoot, "logs", "stderr.log") };
  const command = { executable: process.execPath, args: ["--import", "tsx", copyPath], cwd: workspaceRoot };
  const sourceInfo = {
    path: sourcePath,
    sha256: digest(original.bytes),
    copyPath,
    copySha256: digest(Buffer.from(transformed.rewritten, "utf8")),
    transformations: transformed.result,
    fixtures: fixtureCopies.map((fixture) => ({
      sourcePath: fixture.sourcePath,
      sourceSha256: digest(fixture.source.bytes),
      copyPath: fixture.copyPath,
      copySha256: digest(Buffer.from(fixture.transformed.rewritten, "utf8")),
      transformations: fixture.transformed.result,
    })),
  };
  const dependencies = {
    directImports: transformed.imports,
    tsxVersion: await packageVersion("tsx"),
    parser: { package: "prettier", version: await packageVersion("prettier"), entry: "prettier/plugins/babel" },
    dockerRequiredImages: dockerImages[suite] || [],
    docker: null,
    embeddedPostgres: {
      referenced: /\bstartDatabase\b/.test(original.source) || suite === "p1314-api",
      packageVersion: await packageVersion("@embedded-postgres/windows-x64"),
      nativeBinaryPresent: await lstat(join(workspaceRoot, "node_modules", "@embedded-postgres", "windows-x64", "native", "bin", "initdb.exe"))
        .then((info) => info.isFile() && !info.isSymbolicLink(), () => false),
      runtimeUse: "not independently observed by runner",
    },
    inheritedEnvironmentKeys:Object.keys(suiteEnvironment).sort(),
  };
  const receipt = {
    schema: "duli-p15-legacy-regression-run-v1",
    runId: uuid,
    suite,
    round: Number(roundText),
    startedAt: start,
    endedAt: null,
    admission,
    platform: {
      os: process.platform,
      architecture: process.arch,
      osRelease: osRelease(),
      nodeVersion: process.version,
      hostnameSha256: digest(hostname()),
      authority: "admitted-host-legacy-regression",
    },
    source: sourceInfo,
    command,
    dependencies,
    stdoutLog: logs.stdout,
    stderrLog: logs.stderr,
    exitCode: null,
    signal: null,
    suiteSpawned: false,
    firstFailure: null,
    scope: "Single legacy regression process only; not P15 case, repetition, environment or stage acceptance.",
    businessSourceBefore:await businessSourceStamp(),
  };

  const stdoutFile = createWriteStream(logs.stdout, { flags: "wx" });
  const stderrFile = createWriteStream(logs.stderr, { flags: "wx" });
  stdoutFile.on("error", () => {});
  stderrFile.on("error", () => {});
  let firstDiagnostic = null;
  const noteLine = (stream, line) => {
    if (stream === "stderr" && !firstDiagnostic && line.trim()) firstDiagnostic = { stream, line: line.slice(0, 2000) };
    const zeroFailureSummary=/\b0\s+failed\b/i.test(line)&&!/[1-9]\d*\s+failed\b/i.test(line);
    let zeroJsonSummary=false;
    try{const summary=JSON.parse(line);zeroJsonSummary=summary?.failed===0&&Number.isSafeInteger(summary.passed)&&summary.passed>0&&summary.error===undefined;}catch{}
    if (!receipt.firstFailure && !zeroFailureSummary && !zeroJsonSummary && /\b(?:FAIL(?:ED)?|ERROR|AssertionError|ERR_[A-Z_]+|not ok)\b/i.test(line)) {
      receipt.firstFailure = { stream, line: line.slice(0, 2000) };
    }
  };

  try {
    const images = dockerImages[suite] || [];
    if (images.length) dependencies.docker = await inspectDocker(images);
    const latestAdmission = await checkAdmission();
    if (latestAdmission.sha256 !== admission.sha256) throw new Error("ENVIRONMENT_ADMISSION_CHANGED");
    const child = spawn(command.executable, command.args, {
      cwd: workspaceRoot,
      env: {...suiteEnvironment,TEMP:join(runRoot,'tmp'),TMP:join(runRoot,'tmp')},
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    receipt.suiteSpawned = Number.isInteger(child.pid);
    const exit = new Promise((done, reject) => {
      child.once("error", () => reject(new Error("SUITE_SPAWN_FAILED")));
      child.once("close", (code, signal) => done({ code, signal }));
    });
    const stdoutDone = pipeline(child.stdout, new RedactedLog("stdout", noteLine), stdoutFile);
    const stderrDone = pipeline(child.stderr, new RedactedLog("stderr", noteLine), stderrFile);
    const outcomes = await Promise.allSettled([exit, stdoutDone, stderrDone]);
    if (outcomes[0].status === "rejected") throw outcomes[0].reason;
    const outcome = outcomes[0].value;
    receipt.exitCode = outcome.code;
    receipt.signal = outcome.signal;
    if (outcome.code !== 0 || outcome.signal) {
      receipt.firstFailure ||= firstDiagnostic || { stream: "runner", line: "SUITE_EXITED_NONZERO" };
      process.exitCode = typeof outcome.code === "number" && outcome.code !== 0 ? outcome.code : 1;
    }
    if (outcomes[1].status === "rejected" || outcomes[2].status === "rejected") {
      receipt.firstFailure ||= { stream: "runner", line: "REDACTED_LOG_WRITE_FAILED" };
      if (!process.exitCode) process.exitCode = 1;
    }
  } catch (error) {
    const line = redact(String(error?.message || error)).line.slice(0, 2000);
    receipt.firstFailure ||= { stream: "runner", line };
    if (!stdoutFile.destroyed) stdoutFile.end();
    if (!stderrFile.destroyed) stderrFile.end(line + "\n");
    await Promise.allSettled([finished(stdoutFile), finished(stderrFile)]);
    process.exitCode = 1;
  } finally {
    receipt.businessSourceAfter=await businessSourceStamp();
    receipt.businessSourceStable=receipt.businessSourceAfter.digest===receipt.businessSourceBefore.digest;
    if(!receipt.businessSourceStable){receipt.firstFailure||={stream:'runner',line:'BUSINESS_SOURCE_CHANGED_DURING_RUN'};process.exitCode=1;}
    receipt.endedAt = new Date().toISOString();
    await writeFile(join(runRoot, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n", {
      encoding: "utf8",
      flag: "wx",
    });
  }
  process.stdout.write(JSON.stringify({
    suite, round: Number(roundText), runRoot, exitCode: receipt.exitCode,
    signal: receipt.signal, firstFailure: receipt.firstFailure,
    scope: "legacy-regression-only",
  }) + "\n");
}

main().catch((error) => {
  process.stderr.write(redact(String(error?.message || error)).line + "\n");
  process.exitCode = 1;
});
