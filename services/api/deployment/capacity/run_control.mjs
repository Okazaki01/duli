import https from "node:https";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { randomUUID, randomBytes } from "node:crypto";
import { appendFile, writeFile } from "node:fs/promises";
import { resolve, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { run, privateDirectory } from "../recovery/windows-common.mjs";

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    duration: { type: "string", default: "900" },
    users: { type: "string", default: "20" },
    interval: { type: "string", default: "4000" },
    sampler: { type: "string" },
  },
});
const output = resolve(values.output ?? "");
const duration = Number(values.duration),
  userCount = Number(values.users),
  interval = Number(values.interval);
if (
  !relative(resolve("work/tasks"), output) ||
  relative(resolve("work/tasks"), output).startsWith("..") ||
  !values.output
)
  throw Error("OUTPUT_MUST_BE_TASK_DIRECTORY");
if (
  !Number.isInteger(duration) ||
  duration < 30 ||
  duration > 1800 ||
  !Number.isInteger(userCount) ||
  userCount < 2 ||
  userCount > 20 ||
  !Number.isInteger(interval) ||
  interval < 1000
)
  throw Error("LOAD_CONTRACT_INVALID");
if (
  values.sampler &&
  !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(values.sampler)
)
  throw Error("SAMPLER_ID_INVALID");
await privateDirectory(output);
const runId = randomUUID(),
  prefix = "duli-s85-" + runId;
const journal = {
  runId,
  prefix,
  plannedEmails: Array.from(
    { length: userCount },
    (_, index) => prefix + "-" + index + "@example.test",
  ),
  users: [],
};
await writeFile(
  join(output, "owned-accounts.json"),
  JSON.stringify(journal, null, 2),
  { flag: "wx" },
);
const origin = "https://api.duli-ai.cn";
const samples = [],
  users = [];
let generation,
  port,
  transport,
  pulseTimer,
  pulsePending,
  verifyResources,
  phase = "setup",
  aborted = false;
const pulses = [];
const started = performance.now();
const startedAtUtc = new Date().toISOString();
const agent = new https.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 20,
});
const pause = (ms) => new Promise((accept) => setTimeout(accept, ms));

async function request(label, path, { method = "GET", body, user } = {}) {
  const payload =
    body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const before = performance.now();
  const response = await new Promise((accept, reject) => {
    const req = https.request(
      {
        hostname: "api.duli-ai.cn",
        servername: "api.duli-ai.cn",
        port,
        path: "/api/v1" + path,
        method,
        agent,
        lookup: (_host, _options, callback) =>
          callback(null, [{ address: "127.0.0.1", family: 4 }]),
        headers: {
          Host: "api.duli-ai.cn",
          Origin: origin,
          ...(payload
            ? {
                "Content-Type": "application/json",
                "Content-Length": payload.length,
              }
            : {}),
          ...(generation ? { "X-Duli-Generation": generation } : {}),
          ...(user
            ? {
                Cookie: user.cookie,
                "X-CSRF-Token": user.csrf,
                "X-Account-Id": user.id,
              }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) req.destroy(Error("RESPONSE_TOO_LARGE"));
          else chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => {
          let data;
          try {
            data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {}
          accept({
            status: res.statusCode,
            data,
            cookie: res.headers["set-cookie"]?.[0]?.split(";")[0],
          });
        });
      },
    );
    req.setTimeout(15000, () => req.destroy(Error("REQUEST_TIMEOUT")));
    req.on("error", reject);
    req.end(payload);
  }).catch((error) => ({ status: 0, error: error.code ?? "NETWORK_ERROR" }));
  const row = {
    elapsedSeconds: Math.round((performance.now() - started) / 1000),
    phase,
    label,
    status: response.status,
    milliseconds: Math.round((performance.now() - before) * 100) / 100,
    code: response.data?.code ?? response.error ?? null,
    receipt: response.data?.status ?? null,
  };
  samples.push(row);
  await appendFile(join(output, "requests.jsonl"), JSON.stringify(row) + "\n");
  return response;
}
function expect(response, status, label) {
  if (response.status !== status)
    throw Error(
      label + "_HTTP_" + response.status + "_" + (response.data?.code ?? ""),
    );
  return response.data;
}
async function state(user) {
  return expect(
    await request("web-state", "/account-web/state", { user }),
    200,
    "STATE",
  );
}
async function mutate(user, path, body, domain) {
  const revision = domain ? (await state(user)).accountWeb.versions[domain] : 0;
  const operationId = randomUUID();
  const result = expect(
    await request(
      path === "/tasks" ? "plan-write" : "practice-write",
      "/account-web/mutations",
      {
        method: "POST",
        user,
        body: {
          operationId,
          path,
          method: "POST",
          body: {
            ...body,
            ...(path.includes("attempts") ? { operationId } : {}),
          },
          baseRevision: revision,
        },
      },
    ),
    200,
    "MUTATE",
  );
  if (result.status !== "APPLIED")
    throw Error("MUTATION_RECEIPT_" + (result.code ?? result.status));
}
async function action(user, index) {
  const choice = index % 20;
  if (choice < 4)
    expect(await request("notes-page", "/notes-page", { user }), 200, "NOTES");
  else if (choice < 7)
    expect(await request("plan-read", "/learning-plan", { user }), 200, "PLAN");
  else if (choice < 10)
    expect(
      await request("history-read", "/learning-history", { user }),
      200,
      "HISTORY",
    );
  else if (choice < 13) await state(user);
  else if (choice < 15)
    expect(await request("account-me", "/auth/me", { user }), 200, "ME");
  else if (choice < 17) {
    const result = expect(
      await request("note-write", "/notes", {
        method: "POST",
        user,
        body: {
          title: "S8.5合成笔记 " + index,
          body: "容量验证资料。".repeat(80),
          operationId: randomUUID(),
        },
      }),
      201,
      "NOTE_WRITE",
    );
    if (!result.item?.id) throw Error("NOTE_RECEIPT_MISSING");
  } else if (choice < 19)
    await mutate(
      user,
      "/tasks",
      {
        title: "S8.5合成计划 " + index,
        subject: "accounting",
        minutes: 20,
        dueDate: "2026-12-01",
      },
      "plan",
    );
  else
    await mutate(
      user,
      "/learning/core/attempts",
      {
        questionId: "tax-written-01",
        version: "DULI-CPA-CORE-2026-v1",
        answers: { p1: "S8.5合成作答" },
        allowReferenceYear: true,
      },
      "history",
    );
}
function statistics(rows) {
  const times = rows.map((item) => item.milliseconds).sort((a, b) => a - b);
  const percentile = (p) =>
    times.length
      ? times[Math.min(times.length - 1, Math.ceil(times.length * p) - 1)]
      : null;
  const counts = {};
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return {
    requests: rows.length,
    statusCounts: counts,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
    p99Ms: percentile(0.99),
    maxMs: times.at(-1) ?? null,
    failed: rows.filter(
      (row) =>
        row.status < 200 || row.status >= 300 || row.receipt === "REJECTED",
    ).length,
  };
}

try {
  const listener = createServer();
  await new Promise((accept) => listener.listen(0, "127.0.0.1", accept));
  port = listener.address().port;
  await new Promise((accept) => listener.close(accept));
  transport = spawn(
    "ssh",
    [
      "-N",
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ConnectTimeout=12",
      "-L",
      "127.0.0.1:" + port + ":127.0.0.1:18443",
      "duli",
    ],
    { windowsHide: true, stdio: "ignore" },
  );
  await pause(700);
  const health = expect(await request("health", "/health"), 200, "HEALTH");
  if (health.releaseId !== "ux-20261115-04" || !health.syncGeneration)
    throw Error("LIVE_RELEASE_NOT_APPROVED");
  generation = health.syncGeneration;
  for (let index = 0; index < userCount; index++) {
    const response = await request("register", "/auth/register", {
      method: "POST",
      body: {
        email: journal.plannedEmails[index],
        password: randomBytes(24).toString("base64url"),
        displayName: "S8.5合成用户",
      },
    });
    const data = expect(response, 201, "REGISTER");
    if (!data.user?.id || !data.csrfToken || !response.cookie)
      throw Error("REGISTER_SESSION_MISSING");
    users.push({
      id: data.user.id,
      cookie: response.cookie,
      csrf: data.csrfToken,
    });
    journal.users.push({
      id: data.user.id,
      email: journal.plannedEmails[index],
    });
    await writeFile(
      join(output, "owned-accounts.json"),
      JSON.stringify(journal, null, 2),
    );
  }
  phase = "smoke";
  for (let i = 0; i < 20; i++) await action(users[0], i);
  const beforeIsolation = expect(
    await request("isolation-source", "/notes", { user: users[0] }),
    200,
    "ISOLATION_SOURCE",
  );
  const targetId = beforeIsolation.items?.[0]?.id;
  if (!targetId) throw Error("ISOLATION_NOTE_MISSING");
  expect(
    await request("cross-account-denied", "/notes/" + targetId, {
      user: users[1],
    }),
    404,
    "ISOLATION",
  );
  console.log(
    JSON.stringify({
      status: "RUNNING",
      runId,
      users: userCount,
      durationSeconds: duration,
      perUserIntervalMs: interval,
      output,
    }),
  );
  phase = "sustained";
  const soakStarted = performance.now();
  if (values.sampler) {
    const pulse = async () => {
      const before = performance.now();
      try {
        const result = (
          await run(
            "ssh",
            [
              "-T",
              "-o",
              "BatchMode=yes",
              "-o",
              "StrictHostKeyChecking=yes",
              "-o",
              "ConnectTimeout=10",
              "duli",
              "sudo -n /usr/bin/python3 /srv/duli/control/nonprod/evidence/s85-20261115/" +
                values.sampler +
                "/sample_control.py " +
                values.sampler +
                " --pulse",
            ],
            { timeout: 15000 },
          )
        ).toString();
        if (!result.includes("DULI_PULSE")) throw Error("PULSE_MISSING");
        pulses.push({
          elapsedSeconds: Math.round((performance.now() - soakStarted) / 1000),
          milliseconds: Math.round(performance.now() - before),
          status: "PASS",
        });
      } catch {
        aborted = true;
        pulses.push({
          elapsedSeconds: Math.round((performance.now() - soakStarted) / 1000),
          status: "RESOURCE_GUARD_OR_SSH_FAILURE",
        });
      }
    };
    verifyResources = pulse;
    await pulse();
    pulseTimer = setInterval(() => {
      if (!pulsePending)
        pulsePending = pulse().finally(() => {
          pulsePending = undefined;
        });
    }, 30000);
  }
  await Promise.all(
    users.map(async (user, userIndex) => {
      await pause((userIndex * interval) / userCount);
      for (
        let index = 0;
        performance.now() - soakStarted < duration * 1000 && !aborted;
        index++
      ) {
        const tick = performance.now();
        try {
          await action(user, index + userIndex);
        } catch (error) {
          aborted = true;
          await appendFile(
            join(output, "failures.jsonl"),
            JSON.stringify({ phase, message: error.message }) + "\n",
          );
        }
        await pause(Math.max(0, interval - (performance.now() - tick)));
      }
    }),
  );
  const sustainedDurationSeconds = (performance.now() - soakStarted) / 1000;
  if (aborted) throw Error("SUSTAINED_OPERATION_FAILED");
  phase = "overload";
  const overload = await Promise.all(
    Array.from({ length: 80 }, (_, index) =>
      request("web-state-burst", "/account-web/state", {
        user: users[index % users.length],
      }),
    ),
  );
  if (
    overload.some(
      (response) =>
        response.status !== 200 &&
        !(
          response.status === 503 && response.data?.code === "WEB_CAPACITY_BUSY"
        ),
    )
  )
    throw Error("OVERLOAD_UNEXPECTED_RESPONSE");
  phase = "recovery";
  for (const user of users) {
    await state(user);
    expect(await request("post-burst-health", "/health"), 200, "RECOVERY");
  }
  clearInterval(pulseTimer);
  if (pulsePending) await pulsePending;
  if (verifyResources) await verifyResources();
  if (aborted) throw Error("RESOURCE_VERIFICATION_FAILED");
  const normal = samples.filter((row) => row.phase === "sustained"),
    stats = statistics(normal);
  const result = {
    status: stats.failed === 0 && stats.p95Ms < 500 ? "PASS" : "SLO_NOT_MET",
    runId,
    users: userCount,
    startedAtUtc,
    durationSeconds: Math.round((performance.now() - soakStarted) / 1000),
    sustainedDurationSeconds,
    contract: {
      sustainedSeconds: duration,
      perUserIntervalMs: interval,
      nominalActionsPerSecond: (userCount * 1000) / interval,
    },
    sustained: stats,
    byEndpoint: Object.fromEntries(
      [...new Set(normal.map((row) => row.label))].map((label) => [
        label,
        statistics(normal.filter((row) => row.label === label)),
      ]),
    ),
    overload: statistics(samples.filter((row) => row.phase === "overload")),
    sshPulses: pulses,
    isolation: "PASS",
    postBurstRecovery: "PASS",
    realTlsVerified: true,
    releaseId: health.releaseId,
    automaticWriteRetries: 0,
  };
  await writeFile(
    join(output, "load-result.json"),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
} catch (error) {
  await writeFile(
    join(output, "load-result.json"),
    JSON.stringify(
      {
        status: "FAIL",
        runId,
        phase,
        code: error.message,
        statistics: statistics(samples),
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({ status: "FAIL", runId, phase, code: error.message }),
  );
  process.exitCode = 1;
} finally {
  clearInterval(pulseTimer);
  if (pulsePending) await pulsePending;
  agent.destroy();
  if (transport) transport.kill();
}
