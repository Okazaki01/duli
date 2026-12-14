import { spawn, spawnSync } from "node:child_process";
import { readFile, writeFile, mkdir, access, statfs } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { once } from "node:events";
import {
  S3Client,
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketVersioningCommand,
  GetBucketVersioningCommand,
  PutObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
const smoke = process.argv.includes("--probe"),
  profile = resolve(
    smoke
      ? "work/tasks/duli-p12/devstack-probe-v2"
      : ".local/duli-asset-storage",
  ),
  label = smoke ? "probe" : "workspace";
const docker =
  process.env.DULI_DOCKER_CLI ??
  join(
    process.env.LOCALAPPDATA,
    "Programs/DockerDesktop/resources/bin/docker.exe",
  );
if (process.platform !== "win32")
  throw Error("Use an external HTTPS S3 service on this platform.");
const exists = async (p) => {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
};
function command(bin, args, input) {
  const env = { ...process.env };
  if (bin.toLowerCase().endsWith("powershell.exe"))
    for (const k of Object.keys(env))
      if (k.toLowerCase() === "psmodulepath") delete env[k];
  const p = spawnSync(bin, args, {
    env,
    input,
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
  });
  if (p.status !== 0) throw Error("Local component unavailable: " + args[0]);
  return p.stdout.trim();
}
function dpapi(mode, value) {
  const ps =
    mode === "seal"
      ? "$v=[Console]::In.ReadToEnd(); ConvertTo-SecureString $v -AsPlainText -Force | ConvertFrom-SecureString"
      : "$s=ConvertTo-SecureString ([Console]::In.ReadToEnd()); [System.Net.NetworkCredential]::new('', $s).Password";
  return command(
    join(
      process.env.SystemRoot,
      "System32/WindowsPowerShell/v1.0/powershell.exe",
    ),
    ["-NoProfile", "-NonInteractive", "-Command", ps],
    value,
  );
}
if (!smoke) {
  const check = createServer();
  check.listen(4317, "127.0.0.1");
  await once(check, "listening");
  await new Promise((r) => check.close(r));
}
await mkdir(profile, { recursive: true });
const disk = await statfs(profile);
if (disk.bavail * disk.bsize < 30 * 1024 ** 3)
  throw Error("Insufficient free disk for optional validation service");
const data = join(profile, "data");
await mkdir(data, { recursive: true });
const cfg = join(profile, "credentials.dpapi");
let s;
if (await exists(cfg))
  s = JSON.parse(dpapi("open", await readFile(cfg, "utf8")));
else {
  const check = createServer();
  check.listen(0, "127.0.0.1");
  await once(check, "listening");
  const port = check.address().port;
  await new Promise((r) => check.close(r));
  s = {
    id: randomUUID(),
    port,
    key: randomBytes(16).toString("hex"),
    secret: randomBytes(32).toString("hex"),
    runtimeKey: randomBytes(16).toString("hex"),
    runtimeSecret: randomBytes(32).toString("hex"),
  };
  await writeFile(cfg, dpapi("seal", JSON.stringify(s)), { flag: "wx" });
}
const name = "duli-s3-" + s.id,
  endpoint = "http://127.0.0.1:" + s.port,
  bucket = "duli-assets-" + s.id;
const list = command(docker, [
  "ps",
  "-a",
  "--filter",
  "name=^/" + name + "$",
  "--format",
  "{{.Names}}",
]);
let started = false;
try {
  if (!list) {
    command(docker, [
      "run",
      "-d",
      "--name",
      name,
      "--label",
      "duli.storage=" + s.id,
      "--label",
      "duli.profile=" + label,
      "--user",
      "1000:1000",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--read-only",
      "--memory",
      "1g",
      "--cpus",
      "1",
      "--pids-limit",
      "128",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=64m",
      "--tmpfs",
      "/run/asset-keys:rw,noexec,nosuid,uid=1000,gid=1000,mode=0700,size=1m",
      "--log-opt",
      "max-size=5m",
      "--log-opt",
      "max-file=2",
      "--publish",
      "127.0.0.1:" + s.port + ":8333",
      "--mount",
      "type=bind,source=" + data + ",target=/data",
      "--entrypoint",
      "sh",
      "chrislusf/seaweedfs@sha256:57877e32bb90073b37dc109b438ba66e84fd5ed9ced5f5c04f56444ef243ce59",
      "-ec",
      "while [ ! -s /run/asset-keys/storage.json ]; do sleep 1; done; exec /usr/bin/weed mini -dir=/data -ip=127.0.0.1 -ip.bind=0.0.0.0 -s3.config=/run/asset-keys/storage.json -master.volumeSizeLimitMB=256 -volume.max=16 -admin.ui=false -webdav=false",
    ]);
    started = true;
  } else {
    const info = JSON.parse(command(docker, ["inspect", name]))[0];
    if (
      info.Config.Labels["duli.storage"] !== s.id ||
      info.HostConfig.PortBindings["8333/tcp"]?.[0]?.HostIp !== "127.0.0.1"
    )
      throw Error("Unexpected container identity or network");
    if (!info.State.Running) {
      command(docker, ["start", name]);
      started = true;
    }
  }
  if (started)
    command(
      docker,
      [
        "exec",
        "-i",
        name,
        "sh",
        "-ec",
        "umask 077; cat >/run/asset-keys/new.json && mv /run/asset-keys/new.json /run/asset-keys/storage.json",
      ],
      JSON.stringify({
        identities: [
          {
            name: "duli-provision",
            credentials: [{ accessKey: s.key, secretKey: s.secret }],
            actions: ["Admin", "Read", "Write", "List", "Tagging"],
          },
          {
            name: "duli-runtime",
            credentials: [
              { accessKey: s.runtimeKey, secretKey: s.runtimeSecret },
            ],
            actions: ["Read", "Write", "List", "Tagging"].map(
              (a) => a + ":" + bucket,
            ),
          },
        ],
      }),
    );
  const client = new S3Client({
    endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    maxAttempts: 1,
    credentials: { accessKeyId: s.key, secretAccessKey: s.secret },
  });
  let ready = false;
  try {
    for (let i = 0; i < 45; i++) {
      try {
        await client.send(new HeadBucketCommand({ Bucket: bucket }), {
          abortSignal: AbortSignal.timeout(1500),
        });
        ready = true;
        break;
      } catch (e) {
        if (e.$metadata?.httpStatusCode === 404) {
          await client.send(new CreateBucketCommand({ Bucket: bucket }));
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 650));
      }
    }
    if (!ready) throw Error("S3 readiness timed out");
    if (
      (await client.send(new GetBucketVersioningCommand({ Bucket: bucket })))
        .Status !== "Enabled"
    )
      await client.send(
        new PutBucketVersioningCommand({
          Bucket: bucket,
          VersioningConfiguration: { Status: "Enabled" },
        }),
      );
    if (
      (await client.send(new GetBucketVersioningCommand({ Bucket: bucket })))
        .Status !== "Enabled"
    )
      throw Error("Versioning not active");
    console.log("独砺：已核验持久 S3 桶版本与回环监听。");
  } finally {
    client.destroy();
  }
  if (smoke) {
    const limited = new S3Client({
      endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: {
        accessKeyId: s.runtimeKey,
        secretAccessKey: s.runtimeSecret,
      },
    });
    try {
      const key = "probe/" + randomUUID();
      const v = await limited.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: "synthetic" }),
      );
      if (!v.VersionId) throw Error("Missing version");
      await limited.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: key,
          VersionId: v.VersionId,
        }),
      );
      console.log("Scoped storage credential: versioned write/delete passed");
    } finally {
      limited.destroy();
    }
  }
  if (!smoke) {
    const child = spawn(process.execPath, ["scripts/local-runtime.mjs"], {
      windowsHide: true,
      stdio: "inherit",
      env: {
        ...process.env,
        DULI_S3_ENDPOINT: endpoint,
        DULI_S3_REGION: "us-east-1",
        DULI_S3_BUCKET: bucket,
        DULI_S3_ACCESS_KEY_ID: s.runtimeKey,
        DULI_S3_SECRET_ACCESS_KEY: s.runtimeSecret,
        DULI_S3_DATA_ROOT: data,
        DULI_BUCKET_LIMIT_BYTES: String(3 * 1024 ** 3),
      },
    });
    process.once("SIGINT", () => child.kill("SIGINT"));
    process.once("SIGTERM", () => child.kill("SIGTERM"));
    const [code] = await once(child, "exit");
    process.exitCode = code ?? 1;
  }
} finally {
  if (started) command(docker, ["stop", "--time", "4", name]);
}
