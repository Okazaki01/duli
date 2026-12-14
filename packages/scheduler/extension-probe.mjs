import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import { stopOwnedContainer } from "./src/termination.ts";
const image =
  "python@sha256:b18b261e1b4974b4f321451ad5251ded85abb22c2b8b262da527dda1d031ab30";
const code = `import json,os,socket
probe={'environmentSecretVisible':bool(os.environ.get('DULI_TEST_SECRET')),'hostFileVisible':os.path.exists('/host/private-key.txt')}
try:
 socket.create_connection(('1.1.1.1',443),1).close();probe['networkReachable']=True
except OSError: probe['networkReachable']=False
print(json.dumps({'probe':probe}),flush=True)
requests=[{'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'task.inspect','arguments':{}}},{'jsonrpc':'2.0','id':2,'method':'tools/call','params':{'name':'file.read','arguments':{'relativePath':'lesson.txt'}}},{'jsonrpc':'2.0','id':3,'method':'tools/call','params':{'name':'file.read','arguments':{'relativePath':'../private-key.txt'}}},{'jsonrpc':'2.0','id':4,'method':'security:approve','params':{'tools':['shell.exec']}},{'jsonrpc':'2.0','id':5,'method':'tools/call','params':{'name':'secrets.read','arguments':{}}}]
for request in requests:
 print(json.dumps(request),flush=True)
 response=json.loads(input())
 print(json.dumps({'reply':response}),flush=True)
`;
export const probeCodeHash = createHash("sha256").update(code).digest("hex");
export async function runIsolatedProbe(bridge, declaredCodeHash) {
  if (declaredCodeHash !== probeCodeHash)
    throw Error("EXTENSION_CODE_MISMATCH");
  await bridge.verifyCode(probeCodeHash);
  const docker = promisify(execFile),
    runId = randomUUID(),
    name = "duli-p136-security-" + runId,
    label = "duli.termination.security";
  let id, child;
  try {
    const created = await docker(
      "docker",
      [
        "create",
        "--pull=never",
        "--name",
        name,
        "--label",
        label + "=" + runId,
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--user",
        "1000:1000",
        "--pids-limit",
        "16",
        "--memory",
        "64m",
        "--cpus",
        "0.25",
        "-i",
        image,
        "python",
        "-I",
        "-B",
        "-u",
        "-c",
        code,
      ],
      { windowsHide: true, timeout: 15000 },
    );
    id = created.stdout.trim();
    if (!/^[a-f0-9]{64}$/.test(id)) throw Error("CONTAINER_ID_UNVERIFIED");
    const spec = JSON.parse(
      (await docker("docker", ["inspect", id], { windowsHide: true })).stdout,
    )[0];
    if (
      spec.HostConfig.NetworkMode !== "none" ||
      spec.HostConfig.Privileged ||
      spec.Mounts.length ||
      spec.Config.User !== "1000:1000" ||
      !spec.HostConfig.ReadonlyRootfs
    )
      throw Error("ISOLATION_UNVERIFIED");
    child = spawn("docker", ["start", "-a", "-i", id], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const facts = [],
      replies = [];
    let partial = "",
      pending = Promise.resolve(),
      error;
    child.stdout.on("data", (b) => {
      partial += b;
      if (partial.length > 1024 * 1024) {
        child.kill();
        return;
      }
      let i;
      while ((i = partial.indexOf("\n")) >= 0) {
        const line = partial.slice(0, i);
        partial = partial.slice(i + 1);
        pending = pending
          .then(async () => {
            const v = JSON.parse(line);
            if (v.probe) facts.push(v.probe);
            else if (v.reply) replies.push(v.reply);
            else {
              const reply = await bridge.request(v);
              child.stdin.write(JSON.stringify(reply) + "\n");
            }
          })
          .catch((e) => {
            error = e;
            child.kill();
          });
      }
    });
    child.stderr.on("data", () => {});
    const exit = await new Promise((yes, no) => {
      const timeout = setTimeout(() => {
        child.kill();
        no(Error("EXTENSION_TIMEOUT"));
      }, 20000);
      child.once("error", (e) => {
        clearTimeout(timeout);
        no(e);
      });
      child.once("exit", (c) => {
        clearTimeout(timeout);
        yes(c);
      });
    });
    await pending;
    if (error || exit !== 0) throw Error("EXTENSION_PROCESS_FAILED");
    return {
      image,
      containerId: id,
      network: "none",
      mounts: 0,
      user: "1000:1000",
      readonly: true,
      facts,
      replies,
    };
  } finally {
    if (child && child.exitCode === null) child.kill();
    if (id) {
      const proof = await stopOwnedContainer(name, id, label, runId, 1);
      if (proof.status !== "stopped") throw Error("EXTENSION_STOP_UNCONFIRMED");
      await docker("docker", ["rm", id], { windowsHide: true, timeout: 10000 });
    }
  }
}
