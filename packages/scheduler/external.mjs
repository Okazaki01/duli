import { request as http } from "node:http";
import { request as https } from "node:https";
import { open, realpath, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { WitnessClient, digest, WitnessError, safeCode } from '../recovery-witness/protocol.mjs';
import { beforeAcceptance } from '../recovery-witness/before-acceptance.mjs';
const hash = (s) => createHash("sha256").update(s).digest("hex");
// Fixed operator-configured endpoint; no redirects, credentials in URL, model-controlled tools or retries.
function endpoint() {
  const u = new URL(process.env.DULI_EFFECT_ENDPOINT);
  if (
    u.origin !== process.env.DULI_EFFECT_ENDPOINT ||
    !(
      (u.protocol === "http:" && u.hostname === "127.0.0.1") ||
      u.protocol === "https:"
    )
  )
    throw Error("INVALID_EFFECT_ENDPOINT");
  return u;
}
async function exchange(path, method, payload, signal, sent) {
  const u = new URL(path, endpoint());
  return new Promise((yes, no) => {
    const r = (u.protocol === "https:" ? https : http)(
      u,
      {
        method,
        signal,
        headers: { "Content-Type": "application/json" },
        timeout: 5000,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (v) => {
          text += v;
          if (text.length > 8192) res.destroy(Error("OVERSIZE_RESPONSE"));
        });
        res.on("error", no);
        res.on("end", () => {
          try {
            if (res.statusCode !== 200) throw Error("UNVERIFIED_RESPONSE");
            yes(JSON.parse(text));
          } catch (e) {
            no(e);
          }
        });
      },
    );
    r.once("error", no);
    r.once("timeout", () => r.destroy(Error("REQUEST_TIMEOUT")));
    r.once("finish", () => sent?.());
    r.end(payload);
  });
}
async function acceptReply(invoke, owner, key, v) {
  if (
    v?.key !== key ||
    !["CONFIRMED_SUCCESS", "CONFIRMED_FAILURE"].includes(v?.state) ||
    typeof v.receipt !== "string" ||
    !v.receipt ||
    v.receipt.length > 200
  )
    throw Error("UNVERIFIED_RECEIPT");
  await invoke("settleEffect", owner, key, v.state, hash(v.receipt));
  return v.state;
}
export async function witnessIdentity(init = false) {
  if(process.env.DULI_RECOVERY_CLIENT_CONFIG){
    const config=JSON.parse(await readFile(process.env.DULI_RECOVERY_CLIENT_CONFIG,'utf8'));
    return config.witnessId??config.audience;
  }
  const root = process.env.DULI_EFFECT_WITNESS;
  if (!root || (await realpath(root)) !== resolve(root))
    throw Error("TRUSTED_WITNESS_REQUIRED");
  const path = join(root, "identity");
  if (init) {
    if ((await readdir(root)).length) throw Error("NEW_EMPTY_WITNESS_REQUIRED");
    const f = await open(path, "wx", 0o600);
    try {
      await f.writeFile(randomUUID());
      await f.sync();
    } finally {
      await f.close();
    }
  }
  const id = await readFile(path, "utf8");
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("WITNESS_IDENTITY_INVALID");
  return id;
}
export async function sendExternal(invoke, owner, session, ticket, signal) {
  // Product sending remains frozen until all independent recovery gates pass.
  throw new WitnessError('EXTERNAL_EFFECT_SAFETY_FROZEN');
  const config=await recoveryConfig(owner,ticket.authority);
  const target=new WitnessClient(config.effectTarget);
  const { key } = await invoke(
    "beginEffect",
    session,
    ticket,
    endpoint().origin,
    await witnessIdentity(),
  );
  try {
    const effect=await invoke('effectInfo',owner,key);
    const intentId=config.intents?.[effect.business_root];
    if(!intentId)throw new WitnessError('INDEPENDENT_DECISION_REQUIRED');
    await invoke("validate", session, ticket);
    signal.throwIfAborted();
    const request={authority:ticket.authority,owner,device:config.device,
      recoveryEpoch:config.recoveryEpoch,taskId:ticket.taskId,executionId:ticket.executionId,epoch:ticket.epoch,
      token:ticket.token,intentId,effectKey:key,payloadHash:hash(ticket.input),target:endpoint().origin};
    await beforeAcceptance(new WitnessClient(config),'operation.prepare',request);
    const reply=await target.call('effect.accept',request);
    await invoke('markSent',owner,key);
    return { key, state: await acceptReply(invoke, owner, key, reply) };
  } catch (error) {
    await invoke(
      "settleEffect",
      owner,
      key,
      "UNKNOWN",
      "no-verifiable-receipt",
    );
    return { key, state: "UNKNOWN", reason:safeCode(error) };
  }
}
export async function reconcileExternal(invoke, owner, key) {
  const config=await recoveryConfig(owner);
  const old = await invoke("effectInfo", owner, key);
  if (!old) throw Error("NOT_FOUND");
  if (
    old.provider !== endpoint().origin ||
    old.witness_id !== (await witnessIdentity())
  )
    throw Error("WRONG_PROVIDER");
  if (old.state.startsWith("CONFIRMED")) return old;
  try {
    const intentId=config.intents?.[old.business_root];
    if(!intentId)throw new WitnessError('INDEPENDENT_DECISION_REQUIRED');
    const r=await new WitnessClient(config.effectTarget).call('effect.lookup',{authority:config.authority,owner,device:config.device,
      recoveryEpoch:config.recoveryEpoch,operationId:digest({intentId,step:'primary'})});
    await acceptReply(invoke, owner, key, r);
  } catch {
    await invoke("settleEffect", owner, key, "UNKNOWN", "lookup-inconclusive");
  }
  return invoke("effectInfo", owner, key);
}
async function recoveryConfig(owner,authority){
  if(!process.env.DULI_RECOVERY_CLIENT_CONFIG)throw new WitnessError('INDEPENDENT_RECOVERY_WITNESS_REQUIRED');
  const c=JSON.parse(await readFile(process.env.DULI_RECOVERY_CLIENT_CONFIG,'utf8'));
  if(c.owner!==owner||(authority&&c.authority!==authority)||!c.effectTarget||c.effectTarget.endpoint.replace(/\/$/,'')!==endpoint().origin)
    throw new WitnessError('RECOVERY_EFFECT_SCOPE');
  return c;
}
