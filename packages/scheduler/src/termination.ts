import { ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type TerminationEvidence = {
  status: "stopped" | "unconfirmed";
  target: "child-process" | "docker-container";
  identity: string;
  before: Record<string, unknown>;
  after?: Record<string, unknown>;
  action?: string;
  reason?: string;
};

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (Number.isInteger(child.exitCode) || typeof child.signalCode === "string") return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("exit", onExit);
    if (Number.isInteger(child.exitCode) || typeof child.signalCode === "string") finish(true);
  });
}

/** Stop only the process represented by a live Node ChildProcess handle. */
export async function stopChildProcess(child: ChildProcess, timeoutMs = 5000): Promise<TerminationEvidence> {
  const pid = child.pid;
  const identity = `child:${pid ?? "unassigned"}`;
  const before = { pid, exitCode: child.exitCode, signalCode: child.signalCode, killed: child.killed };
  if (!(child instanceof ChildProcess) || pid == null) {
    return { status: "unconfirmed", target: "child-process", identity, before, reason: "missing real child-process handle or pid" };
  }
  if (Number.isInteger(child.exitCode) || typeof child.signalCode === "string") {
    return { status: "stopped", target: "child-process", identity, before, after: { exitCode: child.exitCode, signalCode: child.signalCode }, action: "already-exited" };
  }
  try {
    // Use the retained handle's kill method; never signal a caller-supplied bare PID.
    if (!child.kill()) return { status: "unconfirmed", target: "child-process", identity, before, reason: "child handle refused termination" };
    const exited = await waitForExit(child, timeoutMs);
    return exited
      ? { status: "stopped", target: "child-process", identity, before, after: { exitCode: child.exitCode, signalCode: child.signalCode }, action: "child.kill" }
      : { status: "unconfirmed", target: "child-process", identity, before, after: { exitCode: child.exitCode, signalCode: child.signalCode }, action: "child.kill", reason: "exit was not observed before timeout" };
  } catch (error) {
    return { status: "unconfirmed", target: "child-process", identity, before, reason: error instanceof Error ? error.message : String(error) };
  }
}

type DockerInspect = { Id: string; Name: string; Config?: { Labels?: Record<string, string> }; State?: { Running?: boolean; Status?: string } };

async function inspectContainer(name: string): Promise<DockerInspect> {
  const { stdout } = await execFileAsync("docker", ["inspect", name], { windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 });
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed) || parsed.length !== 1 || !parsed[0] || typeof parsed[0] !== "object") throw new Error("Docker inspect returned an unexpected response");
  return parsed[0] as DockerInspect;
}

/** Stop and verify one precisely identified, label-owned Docker container. */
export async function stopOwnedContainer(
  name: string,
  expectedFullId: string,
  labelName: string,
  labelValue: string,
  timeoutSeconds = 10,
): Promise<TerminationEvidence> {
  const identity = `docker:${name}`;
  const before: Record<string, unknown> = { name, expectedFullId, labelName, labelValue };
  if (!/^duli-p136-[a-z0-9-]{1,48}$/.test(name) || !/^[a-f0-9]{64}$/i.test(expectedFullId) ||
      !/^duli\.termination\.[a-z0-9_.-]{1,80}$/.test(labelName) || !/^[A-Za-z0-9._:-]{1,100}$/.test(labelValue) ||
      !Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 60) {
    return { status: "unconfirmed", target: "docker-container", identity, before, reason: "container identity or label is outside the fixed safe format" };
  }
  let initial: DockerInspect;
  try {
    initial = await inspectContainer(name);
    Object.assign(before, { actualId: initial.Id, actualName: initial.Name, running: initial.State?.Running, label: initial.Config?.Labels?.[labelName] });
  } catch (error) {
    return { status: "unconfirmed", target: "docker-container", identity, before, reason: `pre-stop inspect failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (initial.Id.toLowerCase() !== expectedFullId.toLowerCase() || initial.Name !== `/${name}` || initial.Config?.Labels?.[labelName] !== labelValue) {
    return { status: "unconfirmed", target: "docker-container", identity, before, reason: "full container ID, exact name, or ownership label did not match" };
  }
  if (!initial.State?.Running) {
    return { status: "stopped", target: "docker-container", identity, before, after: { running: false, status: initial.State?.Status }, action: "already-stopped" };
  }
  try {
    await execFileAsync("docker", ["stop", "--time", String(timeoutSeconds), expectedFullId], { windowsHide: true, timeout: (timeoutSeconds + 15) * 1000, maxBuffer: 1024 * 1024 });
    const final = await inspectContainer(name);
    const after = { actualId: final.Id, actualName: final.Name, running: final.State?.Running, status: final.State?.Status, label: final.Config?.Labels?.[labelName] };
    const matches = final.Id.toLowerCase() === expectedFullId.toLowerCase() && final.Name === `/${name}` && final.Config?.Labels?.[labelName] === labelValue;
    return !final.State?.Running && matches
      ? { status: "stopped", target: "docker-container", identity, before, after, action: "docker stop plus inspect" }
      : { status: "unconfirmed", target: "docker-container", identity, before, after, action: "docker stop plus inspect", reason: "post-stop state or ownership identity did not verify" };
  } catch (error) {
    let after: Record<string, unknown> | undefined;
    try {
      const final = await inspectContainer(name);
      after = { actualId: final.Id, actualName: final.Name, running: final.State?.Running, status: final.State?.Status, label: final.Config?.Labels?.[labelName] };
    } catch { /* retain the command failure as the evidence */ }
    return { status: "unconfirmed", target: "docker-container", identity, before, after, reason: `stop or post-stop verification failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}
