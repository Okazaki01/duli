import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server/app.js";
import {
  buildGroundedEnding,
  computeFundDelta,
} from "../../../packages/contracts/src/case-sim-engine.js";

const HEADERS = { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317" };

async function makeApp(dataPath = ":memory:") {
  return createApp({
    dataPath,
    vaultKey: randomBytes(32),
    port: 4317,
  });
}

test("#16 exact fund delta formula across basic/standard/comprehensive risk tiers and 0..4 points", () => {
  const table: [Parameters<typeof computeFundDelta>[0], number, number][] = [
    ["basic", 0, -4],
    ["basic", 1, -2],
    ["basic", 2, 0],
    ["basic", 3, 2],
    ["basic", 4, 4],
    ["standard", 0, -8],
    ["standard", 1, -4],
    ["standard", 2, 0],
    ["standard", 3, 4],
    ["standard", 4, 8],
    ["comprehensive", 0, -12],
    ["comprehensive", 1, -6],
    ["comprehensive", 2, 0],
    ["comprehensive", 3, 6],
    ["comprehensive", 4, 12],
  ];
  for (const [risk, p, expected] of table) {
    assert.equal(computeFundDelta(risk, p).delta, expected, `risk=${risk} p=${p}`);
  }
});

test("#16 grounded endings: negative balance stays negative, comeback 2->6 triggers comeback title", () => {
  const negEnding = buildGroundedEnding({
    endingId: randomUUID(),
    companyName: "宏远装备",
    kind: "bankrupt",
    ledger: [
      {
        operationId: randomUUID(),
        taskId: "t1",
        taskNo: 1,
        taskTitle: "综合大单",
        riskLevel: "comprehensive",
        riskAmount: 12,
        scorePoints: 0,
        delta: -12,
        balanceBefore: 8,
        balanceAfter: -4,
        status: "settled",
        points: [],
        mistakeTags: ["归属期间混淆"],
        bankruptTriggered: true,
        settledAt: new Date().toISOString(),
        deduplicated: false,
      },
    ],
    finalBalance: -4,
    initialBalance: 24,
  });
  assert.equal(negEnding.finalBalance, -4);
  assert.equal(negEnding.title, "坏结局——资不抵债连夜扛走财务章");
  assert.ok(negEnding.narrative.includes("资不抵债"));
  assert.ok(negEnding.narrative.includes("-4"));

  const comebackEnding = buildGroundedEnding({
    endingId: randomUUID(),
    companyName: "晨光新材料",
    kind: "survived",
    ledger: [
      {
        operationId: randomUUID(),
        taskId: "t1",
        taskNo: 1,
        taskTitle: "折旧单1",
        riskLevel: "standard",
        riskAmount: 8,
        scorePoints: 0,
        delta: -8,
        balanceBefore: 10,
        balanceAfter: 2,
        status: "settled",
        points: [],
        mistakeTags: ["折旧费用归属科目误用"],
        bankruptTriggered: false,
        settledAt: new Date().toISOString(),
        deduplicated: false,
      },
      {
        operationId: randomUUID(),
        taskId: "t2",
        taskNo: 2,
        taskTitle: "折旧单2",
        riskLevel: "basic",
        riskAmount: 4,
        scorePoints: 4,
        delta: 4,
        balanceBefore: 2,
        balanceAfter: 6,
        status: "settled",
        points: [],
        mistakeTags: [],
        bankruptTriggered: false,
        settledAt: new Date().toISOString(),
        deduplicated: false,
      },
    ],
    finalBalance: 6,
    initialBalance: 24,
  });
  assert.equal(comebackEnding.title, "险胜结局——公司保住了，红包没保住");
  assert.equal(comebackEnding.tone, "comeback");
});

test("#01 shared company time-point isolation, cross-desk handover, and launch to roleplay", async () => {
  const app = await makeApp();
  try {
    const cat = (await app.inject({ method: "GET", url: "/api/case-sim/catalog", headers: HEADERS })).json();
    const qiao = cat.sharedCompany;
    assert.equal(qiao.caseId, "qiao-shared-company-2026");

    const tpDec31 = qiao.timePoints.find((t: any) => t.id === "2026-12-31");
    assert.ok(tpDec31.visibleAttachmentIds.includes("HT-01"));
    assert.ok(tpDec31.visibleAttachmentIds.includes("FY-01"));
    assert.ok(!tpDec31.visibleAttachmentIds.some((id: string) => id.startsWith("YS-01")), "YS-01 must not leak at 2026-12-31");

    const tpJan08 = qiao.timePoints.find((t: any) => t.id === "2027-01-08-base");
    assert.ok(tpJan08.visibleAttachmentIds.includes("YS-01-BASE"));

    const saveRes = await app.inject({
      method: "POST",
      url: "/api/case-sim/shared-company/desk",
      headers: HEADERS,
      payload: {
        desk: "accounting",
        knownSummary: "2026-12-31 尚未取得验收单，暂不确认主营业务收入，仅记录发出商品与合同负债。",
        pendingItems: ["待 2027-01-08 取得双签验收单 YS-01 后核对控制权转移日"],
        citedEvidenceIds: ["qiao-ht-01", "qiao-fy-01"],
        handoverToDesk: "audit",
        handoverNote: "请审计桌做资产负债表日后截止性测试",
        timePoint: "2026-12-31",
      },
    });
    assert.equal(saveRes.statusCode, 200);
    const saved = saveRes.json().saved;
    assert.equal(saved.handovers.length, 1);
    assert.equal(saved.handovers[0].fromDesk, "accounting");
    assert.equal(saved.handovers[0].toDesk, "audit");

    const launchRes = await app.inject({
      method: "POST",
      url: "/api/case-sim/solo/runs",
      headers: HEADERS,
      payload: {
        templateId: "dual-qiao-handover",
        subjects: ["accounting", "audit"],
        fromSharedCompany: true,
      },
    });
    assert.equal(launchRes.statusCode, 200);
    const run = launchRes.json().run;
    assert.equal(run.fromSharedCompany, true);
    assert.equal(run.balance, 24);
  } finally {
    await app.close();
  }
});

test("#14 480 reimbursement two-step accounting, idempotent day advance, and duplicate-expense detection", async () => {
  const app = await makeApp();
  try {
    const startRes = await app.inject({
      method: "POST",
      url: "/api/case-sim/solo/runs",
      headers: HEADERS,
      payload: { templateId: "acct-reimbursement-480", subjects: ["accounting"] },
    });
    assert.equal(startRes.statusCode, 200);
    let run = startRes.json().run;

    // 追问经办人小陈索要发票与审批表
    const msgRes = await app.inject({
      method: "POST",
      url: `/api/case-sim/solo/runs/${run.id}/messages`,
      headers: HEADERS,
      payload: {
        operationId: randomUUID(),
        channelId: run.channels[0].id,
        text: "@陈默 请把发票和审批单发我一下",
        mentionIds: ["npc-handler-chen"],
        shareAttachmentIds: [],
      },
    });
    assert.equal(msgRes.statusCode, 200);
    run = msgRes.json().run;
    assert.ok(run.unlockedAttachmentIds.includes("att-480-approval"));
    assert.ok(run.unlockedAttachmentIds.includes("att-480-invoice"));

    // 推进至 Day 2 并验证幂等防重复事件
    const adv1 = await app.inject({ method: "POST", url: `/api/case-sim/solo/runs/${run.id}/advance-day`, headers: HEADERS, payload: {} });
    assert.equal(adv1.statusCode, 200);
    assert.equal(adv1.json().advanced, true);
    const msgCountAfterAdv1 = adv1.json().run.messages.length;
    assert.ok(adv1.json().run.unlockedAttachmentIds.includes("att-480-bank"));

    const adv2 = await app.inject({ method: "POST", url: `/api/case-sim/solo/runs/${run.id}/advance-day`, headers: HEADERS, payload: {} });
    assert.equal(adv2.statusCode, 200);
    assert.equal(adv2.json().advanced, false);
    assert.equal(adv2.json().run.messages.length, msgCountAfterAdv1);

    // 收入回单并提交完整正确两步分录（日期 2026-06-18 与 2026-06-20）
    for (const aid of ["att-480-invoice", "att-480-approval", "att-480-bank"]) {
      await app.inject({ method: "POST", url: `/api/case-sim/solo/runs/${run.id}/collect`, headers: HEADERS, payload: { attachmentId: aid } });
    }
    const opId = randomUUID();
    const submitPayload = {
      operationId: opId,
      taskId: run.currentTask.id,
      draft: {
        taskId: run.currentTask.id,
        entries: [
          { date: "2026-06-18", direction: "debit", account: "管理费用", amount: 480 },
          { date: "2026-06-18", direction: "credit", account: "其他应付款", amount: 480 },
          { date: "2026-06-20", direction: "debit", account: "其他应付款", amount: 480 },
          { date: "2026-06-20", direction: "credit", account: "银行存款", amount: 480 },
        ],
        judgmentSummary: "6月18日审批确认费用挂其他应付款，6月20日付款冲销其他应付款，避免重复确认费用。",
        recommendedAction: "",
        reportTarget: "",
        pendingItems: [],
        citedEvidenceIds: ["att-480-invoice", "att-480-approval", "att-480-bank"],
        uncertainClaim: false,
      },
    };
    const sub1 = await app.inject({ method: "POST", url: `/api/case-sim/solo/runs/${run.id}/submit`, headers: HEADERS, payload: submitPayload });
    assert.equal(sub1.statusCode, 200);
    assert.equal(sub1.json().receipt.scorePoints, 4);
    assert.equal(sub1.json().receipt.delta, 8);
    assert.equal(sub1.json().receipt.balanceAfter, 32);

    // 幂等双击重试返回同一回执，不产生第二笔流水
    const sub2 = await app.inject({ method: "POST", url: `/api/case-sim/solo/runs/${run.id}/submit`, headers: HEADERS, payload: submitPayload });
    assert.equal(sub2.statusCode, 200);
    assert.equal(sub2.json().receipt.deduplicated, true);
    assert.equal(sub2.json().run.balance, 32);
    assert.equal(sub2.json().run.ledger.length, 1);
  } finally {
    await app.close();
  }
});

test("#14.18 audit independence DM isolation and PM perspective switch", async () => {
  const app = await makeApp();
  try {
    const start = await app.inject({
      method: "POST",
      url: "/api/case-sim/solo/runs",
      headers: HEADERS,
      payload: { templateId: "audit-independence-shift", subjects: ["audit"] },
    });
    assert.equal(start.statusCode, 200);
    const run = start.json().run;

    // 玩家可以看到姐姐私聊，但切到项目经理赵明远视角时私聊必须被隐藏
    assert.ok(run.messages.some((m: any) => m.channelId === "ch-dm-sister"));
    const persp = await app.inject({
      method: "GET",
      url: `/api/case-sim/solo/runs/${run.id}/perspective/npc-pm-zhao`,
      headers: HEADERS,
    });
    assert.equal(persp.statusCode, 200);
    const pData = persp.json();
    assert.ok(pData.hiddenMessageCount >= 1);
    assert.ok(pData.visibleMessages.every((m: any) => m.channelId !== "ch-dm-sister"));
  } finally {
    await app.close();
  }
});

test("#15 strict dynamic progress gating, never rolls back learnedIds, and lossless swap-task", async () => {
  const app = await makeApp();
  try {
    // 仅勾选固定资产直线法折旧
    const putProg = await app.inject({
      method: "PUT",
      url: "/api/case-sim/progress",
      headers: HEADERS,
      payload: {
        examSystem: "CN_CPA",
        examYear: 2026,
        learnedIds: ["acct.fixed_assets.straight_line"],
        mastery: {},
      },
    });
    assert.equal(putProg.statusCode, 200);

    // 尝试开启未学过的 480 报销或长投大单必须被拦截（409 NO_ELIGIBLE_TASK）
    const blocked = await app.inject({
      method: "POST",
      url: "/api/case-sim/solo/runs",
      headers: HEADERS,
      payload: { templateId: "acct-reimbursement-480", subjects: ["accounting"] },
    });
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.json().error, "NO_ELIGIBLE_TASK");

    // 开启直线法折旧经营局必须放行
    const okRun = await app.inject({
      method: "POST",
      url: "/api/case-sim/solo/runs",
      headers: HEADERS,
      payload: { templateId: "acct-depreciation-straight-line", subjects: ["accounting"] },
    });
    assert.equal(okRun.statusCode, 200);
    const run = okRun.json().run;
    const firstTaskId = run.currentTask.id;

    // 无损换单不扣资金且更换为另一变式
    const swapRes = await app.inject({
      method: "POST",
      url: `/api/case-sim/solo/runs/${run.id}/swap-task`,
      headers: HEADERS,
      payload: { operationId: randomUUID(), reason: "进度核对换单" },
    });
    assert.equal(swapRes.statusCode, 200);
    assert.equal(swapRes.json().swapped, true);
    assert.equal(swapRes.json().run.balance, 24);
    assert.notEqual(swapRes.json().run.currentTask.id, firstTaskId);
  } finally {
    await app.close();
  }
});

test("#16 6 consecutive basic depreciation errors drive 24->0 bankruptcy, seal run, and keep learnedIds intact (T01 offline reload)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "duli-casesim-t01-"));
  const dbPath = join(dir, "study.db");
  try {
    let app = await makeApp(dbPath);
    try {
      await app.inject({
        method: "PUT",
        url: "/api/case-sim/progress",
        headers: HEADERS,
        payload: {
          examSystem: "CN_CPA",
          examYear: 2026,
          learnedIds: ["acct.fixed_assets.straight_line"],
          mastery: { "acct.fixed_assets.straight_line": 70 },
        },
      });

      const start = await app.inject({
        method: "POST",
        url: "/api/case-sim/solo/runs",
        headers: HEADERS,
        payload: { templateId: "acct-depreciation-straight-line", subjects: ["accounting"] },
      });
      assert.equal(start.statusCode, 200);
      let run = start.json().run;
      const balances: number[] = [run.balance];

      for (let i = 0; i < 6; i++) {
        const res = await app.inject({
          method: "POST",
          url: `/api/case-sim/solo/runs/${run.id}/submit`,
          headers: HEADERS,
          payload: {
            operationId: randomUUID(),
            taskId: run.currentTask.id,
            draft: {
              taskId: run.currentTask.id,
              entries: [
                { date: "2026-01-31", direction: "debit", account: "营业外支出", amount: 999 },
                { date: "2026-01-31", direction: "credit", account: "库存现金", amount: 999 },
              ],
              judgmentSummary: "",
              recommendedAction: "",
              reportTarget: "",
              pendingItems: [],
              citedEvidenceIds: [],
              uncertainClaim: false,
            },
          },
        });
        assert.equal(res.statusCode, 200);
        run = res.json().run;
        balances.push(run.balance);
      }

      assert.deepEqual(balances, [24, 20, 16, 12, 8, 4, 0]);
      assert.equal(run.stage, "ended");
      assert.equal(run.ending.kind, "bankrupt");
      assert.equal(run.ending.title, "坏结局——惨死街头");
      assert.ok(run.ending.narrative.includes("一车面包人"));
      assert.ok(run.ending.narrative.includes("法棍"));

      // 封存后不可继续交单
      const afterSeal = await app.inject({
        method: "POST",
        url: `/api/case-sim/solo/runs/${run.id}/submit`,
        headers: HEADERS,
        payload: {
          operationId: randomUUID(),
          taskId: run.currentTaskId,
          draft: { taskId: run.currentTaskId, entries: [], judgmentSummary: "", recommendedAction: "", reportTarget: "", pendingItems: [], citedEvidenceIds: [], uncertainClaim: false },
        },
      });
      assert.equal(afterSeal.statusCode, 409);
      assert.equal(afterSeal.json().error, "RUN_ALREADY_ENDED");

      // 已学知识点绝不回退，仅熟练度下降
      const cat = (await app.inject({ method: "GET", url: "/api/case-sim/catalog", headers: HEADERS })).json();
      assert.ok(cat.progress.learnedIds.includes("acct.fixed_assets.straight_line"));
      assert.ok(cat.progress.mastery["acct.fixed_assets.straight_line"] < 70);

      // T01: 关闭并重新打开本地实例，完整还原离线存档与结局
      const runId = run.id;
      await app.close();
      app = await makeApp(dbPath);
      const reloaded = (await app.inject({ method: "GET", url: `/api/case-sim/solo/runs/${runId}`, headers: HEADERS })).json().run;
      assert.equal(reloaded.stage, "ended");
      assert.equal(reloaded.balance, 0);
      assert.equal(reloaded.ledger.length, 6);
      assert.equal(reloaded.ending.title, "坏结局——惨死街头");
    } finally {
      await app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
