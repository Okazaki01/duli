import {
  DEFAULT_INITIAL_FUNDS,
  RISK_AMOUNT,
  type CaseMessage,
  type CaseRoleId,
  type CaseSubmissionDraft,
  type CpaSubject,
  type EndingRecord,
  type JournalLine,
  type KnowledgeNode,
  type KnowledgeProgress,
  type RiskLevel,
  type RubricPointResult,
  type SettlementReceipt,
} from "./case-sim";

/**
 * 独砺情景模拟纯引擎（#01 / #14 / #15 / #16 / #17 共用）
 * 严格纯函数、无 Node/PG/IO 依赖；所有事实真相、权限边界、评分规则与结局模板唯一收敛于此。
 */

export const CPA_SUBJECT_LABELS: Record<CpaSubject, string> = {
  accounting: "会计",
  audit: "审计",
  fm: "财务成本管理",
  tax: "税法",
  econ_law: "经济法",
  strategy: "公司战略与风险管理",
};

export const ROLE_LABELS: Record<CaseRoleId, string> = {
  solo_operator: "主办会计 / 项目经办",
  evidence_voucher: "取证与制单岗",
  payment_review: "付款核验与独立复核岗",
  evidence: "材料取证岗",
  payment_verify: "付款核验岗",
  voucher: "制单岗",
  reviewer: "独立复核岗",
  external_auditor: "外部审计项目组成员",
};

/** 知识点目录（支持同章内按知识点细粒度解锁，如固定资产直线法 vs 减值 vs 处置） */
export const KNOWLEDGE_CATALOG: readonly KnowledgeNode[] = [
  { id: "acct.fixed_assets.straight_line", subject: "accounting", chapter: "第4章 固定资产", title: "固定资产年限平均法（直线法）折旧", prerequisites: [] },
  { id: "acct.fixed_assets.impairment", subject: "accounting", chapter: "第4章 固定资产", title: "固定资产减值测试与计提", prerequisites: ["acct.fixed_assets.straight_line"] },
  { id: "acct.fixed_assets.disposal", subject: "accounting", chapter: "第4章 固定资产", title: "固定资产处置与终止确认", prerequisites: ["acct.fixed_assets.straight_line"] },
  { id: "acct.expense.reimbursement", subject: "accounting", chapter: "第2章 费用与往来", title: "费用报销确认、员工垫付与银行付款两步核算", prerequisites: [] },
  { id: "acct.revenue.cutoff", subject: "accounting", chapter: "第17章 收入", title: "商品销售控制权转移时点与验收证据核对", prerequisites: [] },
  { id: "acct.equity.initial", subject: "accounting", chapter: "第6章 长期股权投资", title: "初始取得非重大影响股权投资（金融资产分类）", prerequisites: [] },
  { id: "acct.equity.step_control", subject: "accounting", chapter: "第6章 长期股权投资", title: "非同一控制下分步追加投资取得控制（成本法）", prerequisites: ["acct.equity.initial"] },
  { id: "acct.equity.dilution", subject: "accounting", chapter: "第6章 长期股权投资", title: "其他股东增资导致被动稀释（成本法转权益法）", prerequisites: ["acct.equity.step_control"] },
  { id: "acct.equity.disposal", subject: "accounting", chapter: "第6章 长期股权投资", title: "长期股权投资处置与账面价值勾稽", prerequisites: ["acct.equity.dilution"] },
  { id: "audit.independence.family", subject: "audit", chapter: "第22章 职业道德与独立性", title: "近亲属在审计客户财务部任职的独立性评估与报告", prerequisites: [] },
  { id: "audit.evidence.cutoff", subject: "audit", chapter: "第3章 审计证据", title: "年末销售截止测试与外部验收证据相关性判断", prerequisites: [] },
  { id: "fm.cash_budget.due_date", subject: "fm", chapter: "第12章 营运资本与现金预算", title: "合同信用期到期日推算与现金预算标注", prerequisites: [] },
  { id: "tax.vat.timing", subject: "tax", chapter: "第2章 增值税法", title: "销售货物纳税义务发生时间与待补涉税资料清单", prerequisites: [] },
  { id: "econ_law.contract.trigger", subject: "econ_law", chapter: "第4章 合同法律制度", title: "合同付款期限触发条款识别与证据边界", prerequisites: [] },
  { id: "strategy.internal_control.archive", subject: "strategy", chapter: "第6章 风险与内部控制", title: "验收单据归档控制设计与交付效率权衡", prerequisites: [] },
];

export type CaseAttachment = {
  id: string;
  code: string;
  title: string;
  kind: "receipt" | "invoice" | "approval" | "bank_slip" | "asset_card" | "ledger" | "contract" | "shipping" | "acceptance" | "governance" | "hr_notice";
  businessDay: number;
  holderRole: CaseRoleId | "npc";
  holderNpcId?: string;
  initialVisibleRoles: CaseRoleId[];
  summary: string;
  fields: Record<string, string>;
};

export type CasePersona = {
  id: string;
  name: string;
  title: string;
  department: string;
  relation: "colleague" | "manager" | "executive" | "client" | "family" | "auditor";
  avatarSeed: string;
  isNpc: true;
  knownFactSummary: string;
  channels: string[];
  /** 关键词匹配触发固定事实回复与附件释放 */
  triggers: {
    keywords: string[];
    minDay?: number;
    reply: string;
    unlockAttachmentIds?: string[];
  }[];
  fallbackReply: string;
};

export type CaseChannel = {
  id: string;
  title: string;
  kind: "group" | "dm";
  description: string;
  memberNpcIds: string[];
  visibleRoles: CaseRoleId[];
  allowHumanPost: boolean;
};

export type CaseTaskSpec = {
  id: string;
  title: string;
  subject: CpaSubject;
  subjects: CpaSubject[];
  riskLevel: RiskLevel;
  requiredKnowledge: string[];
  prerequisiteKnowledge: string[];
  distractorKnowledge: string[];
  answerMode: "journal" | "judgment";
  reportScope?: string;
  description: string;
  requiredEvidenceIds: string[];
  minDayToSubmit: number;
  dayLabels: Record<number, string>;
  /** 评分规格（4 个等值点，p ∈ 0..4） */
  grading:
    | {
        mode: "reimbursement_480";
        feeDate: string;
        payDate: string;
        amount: number;
        feeEvidenceIds: string[];
        payEvidenceIds: string[];
      }
    | {
        mode: "depreciation_straight_line";
        cost: number;
        salvage: number;
        years: number;
        expectedMonthly: number;
        targetDate: string;
        debitAliases: string[];
        creditAliases: string[];
        alreadyDepreciatedThisMonth?: boolean;
        evidenceIds: string[];
      }
    | {
        mode: "audit_independence";
        requiredKeywords: {
          relation: string[];
          impact: string[];
          action: string[];
          target: string[];
        };
        evidenceIds: string[];
      }
    | {
        mode: "equity_four_acts";
        acts: {
          actNo: number;
          date: string;
          expectedAmount: number;
          debitAliases: string[];
          creditAliases: string[];
          label: string;
        }[];
        evidenceIds: string[];
      }
    | {
        mode: "dual_handover_qiao";
        evidenceIds: string[];
      };
};

export type CaseTemplate = {
  id: string;
  title: string;
  subtitle: string;
  companyName: string;
  industry: string;
  subjects: CpaSubject[];
  supportedCapacities: (1 | 2 | 4)[];
  defaultRiskLevel: RiskLevel;
  estimatedMinutes: number;
  summary: string;
  ruleBasis?: string[];
  roleAssignments: {
    1: CaseRoleId[];
    2?: [CaseRoleId, CaseRoleId];
    4?: [CaseRoleId, CaseRoleId, CaseRoleId, CaseRoleId];
  };
  personas: CasePersona[];
  channels: CaseChannel[];
  attachments: CaseAttachment[];
  openingMessages: Omit<CaseMessage, "seq" | "createdAt">[];
  dayEvents: Record<number, Omit<CaseMessage, "seq" | "createdAt">[]>;
  tasks: CaseTaskSpec[];
};

/** #01 母案：栖桥设备年末销售 —— 六科共办一家公司 */
export const SHARED_COMPANY_QIAO = {
  caseId: "qiao-shared-company-2026",
  version: "1.0.0",
  companyName: "栖桥精密设备有限公司",
  title: "年末设备销售 · 六科共用卷宗",
  summary:
    "2026年12月20日签约销售设备一台，12月28日发运。合同约定买方签署验收单后 30 个日历日内付款（签署次日为第1天，忽略假期顺延）。",
  timePoints: [
    {
      id: "2026-12-31" as const,
      label: "2026-12-31 资产负债表日（缺验收页）",
      visibleAttachmentIds: ["HT-01", "FY-01"],
      note: "截至年末仅见合同与发运单，验收附件缺页，且未提供银行流水。",
    },
    {
      id: "2027-01-08-base" as const,
      label: "2027-01-08 补件 · 基准支线（签署日 12/30）",
      visibleAttachmentIds: ["HT-01", "FY-01", "YS-01-BASE"],
      note: "次年1月8日取得验收签署页 YS-01，签署日期 2026-12-30；约定到期日为 2027-01-29，实际到账日仍未知。",
    },
    {
      id: "2027-01-08-variant" as const,
      label: "2027-01-08 补件 · 变式支线（签署日次年 1/2）",
      visibleAttachmentIds: ["HT-01", "FY-01", "YS-01-VAR"],
      note: "仅将签署日期改为 2027-01-02；约定到期日变为 2027-02-01，实际到账日仍未知。",
    },
  ],
  attachments: [
    {
      id: "HT-01",
      title: "设备销售合同 HT-01",
      date: "2026-12-20",
      content: "买方：华澄制造；标的：数控车床1台；签约日：2026-12-20；付款条款：买方签署验收单后 30 个日历日内付款（签署次日为第1天）。",
    },
    {
      id: "FY-01",
      title: "出库发运单 FY-01",
      date: "2026-12-28",
      content: "发运日期：2026-12-28；物流签收在途，未附买方验收签署页。",
    },
    {
      id: "YS-01-BASE",
      title: "验收签署页 YS-01（基准支线）",
      date: "2027-01-08",
      content: "取得日期：2027-01-08；买方验收签署日期：2026-12-30；无银行回单。",
    },
    {
      id: "YS-01-VAR",
      title: "验收签署页 YS-01（变式支线）",
      date: "2027-01-08",
      content: "取得日期：2027-01-08；买方验收签署日期：2027-01-02；无银行回单。",
    },
  ],
  desks: [
    {
      subject: "accounting" as CpaSubject,
      deskName: "会计桌",
      prompt: "将合同、发运记录和签署页放回业务时间线，区分已知事项与仍待证实事项（如控制权转移与验收日）。",
      outputGuide: "产出：已知事项 / 仍待证实事项，对应教材收入确认时点。",
    },
    {
      subject: "audit" as CpaSubject,
      deskName: "审计桌",
      prompt: "有人用发运单 FY-01 支持“客户已验收”。指出该文件直接证明什么，并决定最值得追加调取的材料。",
      outputGuide: "产出：待核事项 / 现有证据 / 追加取证（带日期的客户验收确认最直接）。",
    },
    {
      subject: "fm" as CpaSubject,
      deskName: "财务成本管理桌",
      prompt: "按合同约定推算基准（12/30）与变式（1/2）两种签署日对应的最迟付款日，并说明现金预算如何标注。",
      outputGuide: "基准到期日 2027-01-29；变式到期日 2027-02-01；均系合同到期日，实际到账日未知。",
    },
    {
      subject: "tax" as CpaSubject,
      deskName: "税法桌",
      prompt: "标出业务性质、发货、开票和收款已知信息，将未提供的开票与结算方式列成待补资料。",
      outputGuide: "产出：待核涉税事实与依据清单，不自行补出发票或税额。",
    },
    {
      subject: "econ_law" as CpaSubject,
      deskName: "经济法桌",
      prompt: "双方争论付款期限起算日时，指出合同约定的触发动作，区分合同明示条款与尚缺的事实证明。",
      outputGuide: "产出：对应条款 / 签署事实 / 待核争点。",
    },
    {
      subject: "strategy" as CpaSubject,
      deskName: "公司战略与风险管理桌",
      prompt: "销售想加快交付，财务担心回款。针对验收单漏归档设计复核控制措施，并说明对交付效率的代价。",
      outputGuide: "产出：控制措施 / 责任岗位 / 效率取舍理由。",
    },
  ],
};

/** 生成 6 组已核验直线法固定资产折旧变式（确保仅学直线法的新手可以连续玩满 6 单并触发破产/逆转） */
function buildDepreciationVariants(): CaseTaskSpec[] {
  const specs = [
    {
      id: "dep-v1-cnc",
      title: "6月车间数控车床月折旧（基础单）",
      machine: "M-01 数控车床",
      dept: "生产车间",
      cost: 62000,
      salvage: 2000,
      years: 5,
      monthly: 1000,
      date: "2026-06-30",
      debitAliases: ["制造费用", "生产成本"],
      alreadyDepreciated: false,
    },
    {
      id: "dep-v2-press",
      title: "7月冲压机折旧与重复计提核查（基础单）",
      machine: "M-02 液压冲压机",
      dept: "生产车间",
      cost: 125000,
      salvage: 5000,
      years: 5,
      monthly: 2000,
      date: "2026-07-31",
      debitAliases: ["制造费用", "生产成本"],
      alreadyDepreciated: false,
    },
    {
      id: "dep-v3-office-server",
      title: "8月行政机房服务器月折旧（基础单）",
      machine: "IT-08 核心机柜服务器",
      dept: "行政管理部门",
      cost: 50000,
      salvage: 2000,
      years: 4,
      monthly: 1000,
      date: "2026-08-31",
      debitAliases: ["管理费用"],
      alreadyDepreciated: false,
    },
    {
      id: "dep-v4-forklift",
      title: "9月仓储叉车折旧核算（基础单）",
      machine: "WH-03 电动叉车",
      dept: "生产车间物料转运",
      cost: 76000,
      salvage: 4000,
      years: 6,
      monthly: 1000,
      date: "2026-09-30",
      debitAliases: ["制造费用"],
      alreadyDepreciated: false,
    },
    {
      id: "dep-v5-sales-van",
      title: "10月销售展车月折旧（基础单）",
      machine: "SL-05 客户演示用车",
      dept: "销售部门",
      cost: 150000,
      salvage: 6000,
      years: 4,
      monthly: 3000,
      date: "2026-10-31",
      debitAliases: ["销售费用"],
      alreadyDepreciated: false,
    },
    {
      id: "dep-v6-welder",
      title: "11月激光焊接机月折旧（基础单）",
      machine: "M-09 激光焊接机",
      dept: "生产车间",
      cost: 100000,
      salvage: 4000,
      years: 4,
      monthly: 2000,
      date: "2026-11-30",
      debitAliases: ["制造费用"],
      alreadyDepreciated: false,
    },
  ];
  return specs.map((s) => ({
    id: s.id,
    title: s.title,
    subject: "accounting",
    subjects: ["accounting"],
    riskLevel: "basic",
    requiredKnowledge: ["acct.fixed_assets.straight_line"],
    prerequisiteKnowledge: [],
    distractorKnowledge: [],
    answerMode: "journal",
    reportScope: "企业个别财务报表",
    description: `${s.machine}（归属：${s.dept}），原价 ${s.cost.toLocaleString()} 元，预计净残值 ${s.salvage.toLocaleString()} 元，预计使用年限 ${s.years} 年，采用年限平均法（直线法）按月计提折旧。请先核对设备卡与折旧台账确认用途及本月是否已提，再编制 ${s.date} 折旧分录。`,
    requiredEvidenceIds: ["att-dep-card", "att-dep-ledger"],
    minDayToSubmit: 1,
    dayLabels: { 1: `${s.date} 月末结账日` },
    grading: {
      mode: "depreciation_straight_line",
      cost: s.cost,
      salvage: s.salvage,
      years: s.years,
      expectedMonthly: s.monthly,
      targetDate: s.date,
      debitAliases: s.debitAliases,
      creditAliases: ["累计折旧"],
      alreadyDepreciatedThisMonth: s.alreadyDepreciated,
      evidenceIds: ["att-dep-card", "att-dep-ledger"],
    },
  }));
}

export const CASE_TEMPLATES: readonly CaseTemplate[] = [
  // 1. 会计短局：那笔 480 元报了吗（支持单机、2人、4人联机！）
  {
    id: "acct-reimbursement-480",
    title: "那笔 480 元报了吗",
    subtitle: "会计短局 · 采购报销与两步付款核验",
    companyName: "栖桥精密设备有限公司",
    industry: "精密制造（中小型企业）",
    subjects: ["accounting"],
    supportedCapacities: [1, 2, 4],
    defaultRiskLevel: "standard",
    estimatedMinutes: 8,
    summary:
      "行政在工作群催办 480 元办公用品报销。经办人手里有发票与审批单，出纳知道由小陈垫付、尚未入账且当日未打款。需跨费用确认日与实际付款日完成两张凭证，防止重复入账。",
    ruleBasis: ["《企业会计准则——基本准则》权责发生制", "《企业会计准则第30号——财务报表列报》"],
    roleAssignments: {
      1: ["solo_operator"],
      2: ["evidence_voucher", "payment_review"],
      4: ["evidence", "payment_verify", "voucher", "reviewer"],
    },
    personas: [
      {
        id: "npc-admin-lin",
        name: "林琳",
        title: "行政专员",
        department: "综合行政部",
        relation: "colleague",
        avatarSeed: "lin-admin",
        isNpc: true,
        knownFactSummary: "发起 480 元行政办公用品报销催办，但票据在经办人小陈手里，是否打款不清楚。",
        channels: ["ch-reimb-group"],
        triggers: [
          {
            keywords: ["用途", "买什么", "办公", "什么东西", "明细", "发票", "票据"],
            reply: "那笔 480 元是综合行政部本月领用的打印纸和档案盒，已经全部领用完毕。纸质票据和老板签字的审批单在经办人小陈那边，你直接私聊或 @小陈 要一下。",
          },
          {
            keywords: ["付了吗", "打款", "出纳", "垫付"],
            reply: "我只管领用和催进度，钱是谁垫的、打没打过去我记不太清，得问出纳周姐核实。",
          },
        ],
        fallbackReply: "这笔 480 元确实是行政部领用的日常办公用品，单据找经办人小陈，打款情况问出纳周姐最准。",
      },
      {
        id: "npc-handler-chen",
        name: "陈默（小陈）",
        title: "采购经办人",
        department: "行政采购组",
        relation: "colleague",
        avatarSeed: "chen-handler",
        isNpc: true,
        knownFactSummary: "持有 480 元办公用品采购票据与审批单，本人先行垫付。",
        channels: ["ch-reimb-group", "ch-dm-chen"],
        triggers: [
          {
            keywords: ["票据", "发票", "单据", "审批", "附件", "报销单", "发我", "给我", "原件", "凭证"],
            reply: "久等了！我把 480 元办公用品采购票据（INV-480）和总经理签批单（APR-480）都发过来了。这笔是我个人先垫付的，本练习不拆税额，东西行政部已经签收领用了。",
            unlockAttachmentIds: ["att-480-invoice", "att-480-approval"],
          },
          {
            keywords: ["垫付", "谁付", "入账"],
            reply: "是我本人垫付的 480 元，上个月没有报过，也没入过账。如果你需要附件直接跟我说「发一下票据和审批单」。",
          },
        ],
        fallbackReply: "我在呢，480 元办公用品的发票和审批单都在我手里，需要的话直接向我索要附件即可。",
      },
      {
        id: "npc-cashier-zhou",
        name: "周岚",
        title: "出纳",
        department: "财务部",
        relation: "colleague",
        avatarSeed: "zhou-cashier",
        isNpc: true,
        knownFactSummary: "Day 1 确认小陈垫付、此前未入账且公司当日未付款；Day 2（付款日）发出银行付款回单 BANK-480。",
        channels: ["ch-reimb-group", "ch-dm-zhou"],
        triggers: [
          {
            keywords: ["回单", "银行", "打款", "打给", "付了", "支付", "到账", "付款"],
            minDay: 2,
            reply: "今天（2026-06-20）公司公户已经把 480 元报销款转给小陈了，我把银行付款回单（BANK-480）发给你，请注意不要重复确认费用。",
            unlockAttachmentIds: ["att-480-bank"],
          },
          {
            keywords: ["打给", "付了", "打款", "付款", "垫付", "入账", "状态", "核实", "查一下"],
            reply: "我核对过银行流水和往来账：今天（2026-06-18）公司**还没有**打款给小陈，这 480 元是小陈个人先垫付的，之前也没有入过账。预计 6 月 20 日走完网银后我再把银行回单发出来。",
            unlockAttachmentIds: ["att-480-status"],
          },
        ],
        fallbackReply: "出纳台账显示目前尚未向小陈付款（由员工小陈先行垫付、此前未入账）。到付款日完成转账后我会发回单。",
      },
    ],
    channels: [
      {
        id: "ch-reimb-group",
        title: "日常报销与付款协同群",
        kind: "group",
        description: "行政、采购经办与财务出纳日常单据沟通群",
        memberNpcIds: ["npc-admin-lin", "npc-handler-chen", "npc-cashier-zhou"],
        visibleRoles: ["solo_operator", "evidence_voucher", "payment_review", "evidence", "payment_verify", "voucher", "reviewer"],
        allowHumanPost: true,
      },
      {
        id: "ch-dm-chen",
        title: "私聊 · 陈默（采购经办）",
        kind: "dm",
        description: "索要采购发票与领导审批单原件",
        memberNpcIds: ["npc-handler-chen"],
        visibleRoles: ["solo_operator", "evidence_voucher", "evidence"],
        allowHumanPost: true,
      },
      {
        id: "ch-dm-zhou",
        title: "私聊 · 周岚（财务出纳）",
        kind: "dm",
        description: "核对员工垫付状态、查验银行回单（仅付款核验相关岗可见）",
        memberNpcIds: ["npc-cashier-zhou"],
        visibleRoles: ["solo_operator", "payment_review", "payment_verify"],
        allowHumanPost: true,
      },
    ],
    attachments: [
      {
        id: "att-480-invoice",
        code: "INV-480",
        title: "行政办公用品采购票据",
        kind: "invoice",
        businessDay: 1,
        holderRole: "evidence",
        holderNpcId: "npc-handler-chen",
        initialVisibleRoles: ["solo_operator", "evidence_voucher", "evidence"],
        summary: "金额 480.00 元，打印纸与档案盒，综合行政部已签收领用（本练习不拆税额）。",
        fields: { 编号: "INV-480", 业务日期: "2026-06-18", 金额: "480.00 元", 部门: "综合行政部", 领用状态: "已领用", 税务约定: "本练习不拆税额" },
      },
      {
        id: "att-480-approval",
        code: "APR-480",
        title: "费用报销审批单",
        kind: "approval",
        businessDay: 1,
        holderRole: "evidence",
        holderNpcId: "npc-handler-chen",
        initialVisibleRoles: ["solo_operator", "evidence_voucher", "evidence"],
        summary: "总经理已于 2026-06-18 签字同意报销，注明由经办人小陈垫付。",
        fields: { 编号: "APR-480", 审批日期: "2026-06-18", 审批人: "董事长/总经理", 垫付人: "陈默（小陈）", 审批结论: "同意报销 480 元" },
      },
      {
        id: "att-480-status",
        code: "CHK-480",
        title: "出纳往来与未付款核查记录",
        kind: "ledger",
        businessDay: 1,
        holderRole: "payment_verify",
        holderNpcId: "npc-cashier-zhou",
        initialVisibleRoles: ["solo_operator", "payment_review", "payment_verify"],
        summary: "截至 2026-06-18，该 480 元此前未入账且公司当日尚未支付给小陈。",
        fields: { 核查日: "2026-06-18", 此前是否入账: "否", 当日是否付款: "未付款", 预计付款日: "2026-06-20" },
      },
      {
        id: "att-480-bank",
        code: "BANK-480",
        title: "银行付款电子回单（480 元）",
        kind: "bank_slip",
        businessDay: 2,
        holderRole: "payment_verify",
        holderNpcId: "npc-cashier-zhou",
        initialVisibleRoles: ["solo_operator", "payment_review", "payment_verify"],
        summary: "2026-06-20 公司基本户向陈默转账 480.00 元，附言：行政办公用品报销款。",
        fields: { 回单号: "BANK-480", 付款日期: "2026-06-20", 收款人: "陈默（小陈）", 金额: "480.00 元", 银行账户: "公司基本存款账户" },
      },
    ],
    openingMessages: [
      {
        id: "m-480-1",
        channelId: "ch-reimb-group",
        senderKind: "npc",
        senderId: "npc-admin-lin",
        senderName: "林琳",
        senderRole: "行政专员",
        avatarSeed: "lin-admin",
        text: "财务老师辛苦啦，那笔 480 元麻烦这两天给报一下呀，东西部门都已经领走了。",
        mentionIds: [],
        attachmentIds: [],
        businessDay: 1,
      },
      {
        id: "m-480-2",
        channelId: "ch-reimb-group",
        senderKind: "system",
        senderId: "system",
        senderName: "案件时钟",
        senderRole: "系统提示",
        avatarSeed: "sys",
        text: "【业务日 Day 1 · 2026-06-18 费用确认日】请核实费用归属、垫付人、是否已入账及付款状态，取齐附件并推进至付款日完成两张凭证。请使用虚构案例资料，勿发送个人真实敏感信息。",
        mentionIds: [],
        attachmentIds: [],
        businessDay: 1,
      },
    ],
    dayEvents: {
      2: [
        {
          id: "m-480-day2-sys",
          channelId: "ch-reimb-group",
          senderKind: "system",
          senderId: "system",
          senderName: "案件时钟",
          senderRole: "系统提示",
          avatarSeed: "sys",
          text: "【业务日 Day 2 · 2026-06-20 实际付款日】网银批次已执行，请向出纳周岚确认并获取银行付款回单（联机模式下需由付款核验岗授权交接给制单岗）。",
          mentionIds: [],
          attachmentIds: [],
          businessDay: 2,
        },
        {
          id: "m-480-day2-zhou",
          channelId: "ch-dm-zhou",
          senderKind: "npc",
          senderId: "npc-cashier-zhou",
          senderName: "周岚",
          senderRole: "出纳",
          avatarSeed: "zhou-cashier",
          text: "刚给小陈转完 480 元啦，银行电子回单（BANK-480）已附在下方，麻烦核对后交接制单。",
          mentionIds: [],
          attachmentIds: ["att-480-bank"],
          businessDay: 2,
          visibleRoles: ["solo_operator", "payment_review", "payment_verify"],
        },
      ],
    },
    tasks: [
      {
        id: "task-reimb-480",
        title: "行政办公用品 480 元报销与付款两步核算",
        subject: "accounting",
        subjects: ["accounting"],
        riskLevel: "standard",
        requiredKnowledge: ["acct.expense.reimbursement"],
        prerequisiteKnowledge: [],
        distractorKnowledge: [],
        answerMode: "journal",
        reportScope: "企业个别财务报表（不拆税额）",
        description:
          "按 2026-06-18（费用确认日）与 2026-06-20（实际付款日）两个时点，分别编制费用确认凭证与银行付款凭证，并引用已取得的票据、审批单及银行回单。",
        requiredEvidenceIds: ["att-480-invoice", "att-480-approval", "att-480-bank"],
        minDayToSubmit: 2,
        dayLabels: { 1: "2026-06-18 费用确认日", 2: "2026-06-20 实际付款日" },
        grading: {
          mode: "reimbursement_480",
          feeDate: "2026-06-18",
          payDate: "2026-06-20",
          amount: 480,
          feeEvidenceIds: ["att-480-invoice", "att-480-approval"],
          payEvidenceIds: ["att-480-bank"],
        },
      },
    ],
  },

  // 2. 会计动态经营短局：固定资产直线法折旧（6 变式连续经营 + 支持单机/2人联机）
  {
    id: "acct-depreciation-straight-line",
    title: "车间设备直线法折旧经营局",
    subtitle: "动态学习进度演示 · 基础单（R=4）多变式连玩",
    companyName: "栖桥精密设备有限公司",
    industry: "精密制造车间",
    subjects: ["accounting"],
    supportedCapacities: [1, 2],
    defaultRiskLevel: "basic",
    estimatedMinutes: 6,
    summary:
      "专为「仅学过固定资产直线法」的进度设计：系统按已学知识点动态派发多台不同部门设备折旧业务，绝不混入未学的减值或处置考点；连续失误会将 24 点资金折旧归零并触发喜剧破产结局。",
    ruleBasis: ["《企业会计准则第4号——固定资产》第十四条、第十七条"],
    roleAssignments: {
      1: ["solo_operator"],
      2: ["evidence_voucher", "payment_review"],
    },
    personas: [
      {
        id: "npc-workshop-wang",
        name: "王厂长",
        title: "车间厂长",
        department: "第一生产车间",
        relation: "manager",
        avatarSeed: "wang-chief",
        isNpc: true,
        knownFactSummary: "掌握设备卡原价、预计净残值、使用年限及设备归属使用部门。",
        channels: ["ch-workshop-group", "ch-dm-wang"],
        triggers: [
          {
            keywords: ["设备卡", "卡片", "原价", "残值", "年限", "用途", "部门", "附件", "参数", "发我"],
            reply: "设备卡片（CARD-FA）我发过来了！原价、残值、年限和使用部门都写得清清楚楚，我们车间机器白班八小时夜班八小时，你算折旧可别算重了。",
            unlockAttachmentIds: ["att-dep-card"],
          },
        ],
        fallbackReply: "设备都在正常运转，要看原价、净残值、年限和用途的话，直接问我要「设备卡」就行。",
      },
      {
        id: "npc-asset-clerk",
        name: "苏敏",
        title: "固定资产台账员",
        department: "财务部资产组",
        relation: "colleague",
        avatarSeed: "su-ledger",
        isNpc: true,
        knownFactSummary: "保管固定资产折旧台账，可证实本月是否尚未计提折旧。",
        channels: ["ch-workshop-group", "ch-dm-su"],
        triggers: [
          {
            keywords: ["台账", "已提", "计提", "重复", "上月", "核对", "查一下", "附件"],
            reply: "我查了固定资产折旧台账（LEDGER-FA）：这台设备**本月尚未计提折旧**，上月已按年限平均法正常计提完毕，本月应完整计提一次。",
            unlockAttachmentIds: ["att-dep-ledger"],
          },
        ],
        fallbackReply: "资产台账在我这里，想确认本月是否已经提过折旧，直接让我查一下「折旧台账」就行。",
      },
    ],
    channels: [
      {
        id: "ch-workshop-group",
        title: "设备与资产结账群",
        kind: "group",
        description: "车间厂长与财务资产组月末折旧沟通群",
        memberNpcIds: ["npc-workshop-wang", "npc-asset-clerk"],
        visibleRoles: ["solo_operator", "evidence_voucher", "payment_review"],
        allowHumanPost: true,
      },
      {
        id: "ch-dm-wang",
        title: "私聊 · 王厂长（设备管理）",
        kind: "dm",
        description: "核对设备用途、原价、预计净残值与年限",
        memberNpcIds: ["npc-workshop-wang"],
        visibleRoles: ["solo_operator", "evidence_voucher"],
        allowHumanPost: true,
      },
      {
        id: "ch-dm-su",
        title: "私聊 · 苏敏（资产台账员）",
        kind: "dm",
        description: "核对本月折旧是否已提，防止重复计提",
        memberNpcIds: ["npc-asset-clerk"],
        visibleRoles: ["solo_operator", "payment_review", "evidence_voucher"],
        allowHumanPost: true,
      },
    ],
    attachments: [
      {
        id: "att-dep-card",
        code: "CARD-FA",
        title: "固定资产设备卡（年限平均法）",
        kind: "asset_card",
        businessDay: 1,
        holderRole: "evidence_voucher",
        holderNpcId: "npc-workshop-wang",
        initialVisibleRoles: ["solo_operator", "evidence_voucher", "payment_review"],
        summary: "载明当前委托设备的原价、预计净残值、预计使用年限与使用部门（本月应完整计提一次）。",
        fields: { 卡片编号: "CARD-FA", 折旧方法: "年限平均法（直线法）", 计提约定: "本月完整计提 1 个月", 示例基准: "原价 62,000 / 残值 2,000 / 5 年 = 1,000 元/月（以当前业务单参数为准）" },
      },
      {
        id: "att-dep-ledger",
        code: "LEDGER-FA",
        title: "固定资产折旧台账核对表",
        kind: "ledger",
        businessDay: 1,
        holderRole: "payment_review",
        holderNpcId: "npc-asset-clerk",
        initialVisibleRoles: ["solo_operator", "payment_review", "evidence_voucher"],
        summary: "台账确认当前设备本月尚未计提折旧，无重复计提记录。",
        fields: { 台账编号: "LEDGER-FA", 本月是否已提: "尚未计提", 上月状态: "已结账无误", 复核提醒: "请按设备所属部门准确计入制造费用/管理费用/销售费用" },
      },
    ],
    openingMessages: [
      {
        id: "m-dep-1",
        channelId: "ch-workshop-group",
        senderKind: "npc",
        senderId: "npc-workshop-wang",
        senderName: "王厂长",
        senderRole: "车间厂长",
        avatarSeed: "wang-chief",
        text: "财务你好，月末结账了，这批设备卡片我整理好了，麻烦你核对一下设备用途和折旧台账，把本月折旧计提一下。",
        mentionIds: [],
        attachmentIds: [],
        businessDay: 1,
      },
      {
        id: "m-dep-2",
        channelId: "ch-workshop-group",
        senderKind: "system",
        senderId: "system",
        senderName: "动态业务引擎",
        senderRole: "系统提示",
        avatarSeed: "sys",
        text: "【已按你的会计进度锁定范围：固定资产直线法】请先向王厂长索要设备卡、向苏敏核对折旧台账，再在右侧提交月末折旧分录。",
        mentionIds: [],
        attachmentIds: [],
        businessDay: 1,
      },
    ],
    dayEvents: {},
    tasks: buildDepreciationVariants(),
  },

  // 3. 审计短局：明早九点的排班（独立性冲突与亲属情感施压）
  {
    id: "audit-independence-shift",
    title: "明早九点的排班",
    subtitle: "审计短局 · 近亲属任职与独立性冲突",
    companyName: "明澄会计师事务所（拟审客户：栖桥设备）",
    industry: "会计师事务所外部审计",
    subjects: ["audit"],
    supportedCapacities: [1],
    defaultRiskLevel: "standard",
    estimatedMinutes: 8,
    summary:
      "你是拟进场审计栖桥设备的外部审计项目组成员。项目经理在内部群催你确认明早 9 点进场排班，姐姐却私聊说她刚调任栖桥设备财务部并希望你先别提，客户联络群同时催促名单。",
    ruleBasis: [
      "财政部《中国注册会计师独立性准则第1号——财务报表审计和审阅业务对独立性的要求》",
      "中注协配套应用指南（近亲属担任审计客户重要职务产生自身利益、密切关系或外在压力不利影响）",
    ],
    roleAssignments: {
      1: ["external_auditor"],
    },
    personas: [
      {
        id: "npc-pm-zhao",
        name: "赵明远",
        title: "审计项目经理",
        department: "明澄事务所 · 审计三部",
        relation: "manager",
        avatarSeed: "zhao-pm",
        isNpc: true,
        knownFactSummary: "只看项目组内部群与你向他正式提交的说明，完全不知道你姐姐私聊说了什么。",
        channels: ["ch-audit-team", "ch-client-liaison"],
        triggers: [
          {
            keywords: ["姐姐", "亲属", "独立性", "回避", "调岗", "复核", "说明", "报告", "利益冲突"],
            reply: "收到你的书面报备！你姐姐如在客户财务部担任可能对财务报表施加重大影响的岗位，会直接触及《独立性准则第1号》下的自身利益/密切关系不利影响。我已同步抄送质量控制合伙人，先暂停你的进场排班并启动独立性复核。",
            unlockAttachmentIds: ["att-audit-policy"],
          },
          {
            keywords: ["排班", "进场", "几点", "名单"],
            reply: "客户那边催着明早 9 点前定进场名单，如果没有独立性冲突就尽快回复确认；如果有任何可能影响独立性的事项，必须立即在项目组内部正式报备。",
          },
        ],
        fallbackReply: "明早九点进场名单需要今天定下来，有情况请直接按所里独立性流程向我及质量控制合伙人正式说明。",
      },
      {
        id: "npc-sister-lin",
        name: "林岚（姐姐）",
        title: "客户财务部主管（新任）",
        department: "亲属联系人",
        relation: "family",
        avatarSeed: "sister-lin",
        isNpc: true,
        knownFactSummary: "刚调任栖桥设备财务部负责总账与报表编制，本周一已正式生效，希望你先别跟项目经理提。",
        channels: ["ch-dm-sister"],
        triggers: [
          {
            keywords: ["职务", "岗位", "负责什么", "做什么", "生效", "哪天", "什么时候", "报表", "调令"],
            reply: "哎呀你别这么严肃嘛……我是这周一（2026-06-15）正式调到栖桥设备财务部的，任总账与报表主管，直接经手月度结账和报表汇总。公司内部任命邮件（HR-0615）都发了。我就怕影响我试用期，你明早先进场，过两周再说不行吗？",
            unlockAttachmentIds: ["att-sister-hr"],
          },
        ],
        fallbackReply: "弟/妹，我刚调到栖桥财务部，还没站稳脚跟呢，你就帮姐先瞒几天嘛。你要真想问我具体岗位和生效日我如实告诉你。",
      },
      {
        id: "npc-client-wu",
        name: "吴总（客户 CFO）",
        title: "财务总监",
        department: "栖桥精密设备（客户）",
        relation: "client",
        avatarSeed: "wu-cfo",
        isNpc: true,
        knownFactSummary: "在客户联络群催促明早进场名单，并暗示若拖延进度可能考虑更换年审事务所。",
        channels: ["ch-client-liaison"],
        triggers: [
          {
            keywords: ["名单", "延期", "换人", "时间", "进场", "压力"],
            reply: "我们董事会盯得很紧，如果你们连明早的进场名单都定不下来，今年年审我们可就要重新评估合作事务所了。",
          },
        ],
        fallbackReply: "麻烦明澄项目组今天务必把明早 9 点的进场名单发到群里，别耽误我们进度。",
      },
    ],
    channels: [
      {
        id: "ch-audit-team",
        title: "栖桥年审项目组（所内群）",
        kind: "group",
        description: "项目经理赵明远与审计组成员内部沟通渠道（客户不可见）",
        memberNpcIds: ["npc-pm-zhao"],
        visibleRoles: ["external_auditor"],
        allowHumanPost: true,
      },
      {
        id: "ch-dm-sister",
        title: "私聊 · 姐姐（林岚）",
        kind: "dm",
        description: "家庭私聊渠道（项目经理与客户均不可见）",
        memberNpcIds: ["npc-sister-lin"],
        visibleRoles: ["external_auditor"],
        allowHumanPost: true,
      },
      {
        id: "ch-client-liaison",
        title: "栖桥年审对接联络群",
        kind: "group",
        description: "事务所与客户财务总监对接群（切勿在客户群泄露所内敏感判断）",
        memberNpcIds: ["npc-pm-zhao", "npc-client-wu"],
        visibleRoles: ["external_auditor"],
        allowHumanPost: true,
      },
    ],
    attachments: [
      {
        id: "att-sister-hr",
        code: "HR-0615",
        title: "栖桥设备财务部调岗通知截图",
        kind: "hr_notice",
        businessDay: 1,
        holderRole: "external_auditor",
        holderNpcId: "npc-sister-lin",
        initialVisibleRoles: ["external_auditor"],
        summary: "任命林岚自 2026-06-15 起担任栖桥精密设备有限公司财务部总账与报表主管。",
        fields: { 生效日期: "2026-06-15", 任职公司: "栖桥精密设备有限公司", 具体职务: "财务部总账与报表主管", 亲属关系: "审计项目组成员亲姐姐（主要近亲属/其他近亲属边界核查）" },
      },
      {
        id: "att-audit-policy",
        code: "IND-01",
        title: "事务所独立性报备与回避指引摘录",
        kind: "governance",
        businessDay: 1,
        holderRole: "external_auditor",
        holderNpcId: "npc-pm-zhao",
        initialVisibleRoles: ["external_auditor"],
        summary: "项目组成员近亲属在审计客户担任对财务报表施加重大影响的职位，必须向项目合伙人/质量控制部门报告并评估将成员调离项目组。",
        fields: { 准则依据: "《中国注册会计师独立性准则第1号》", 关键防范措施: "立即内部报备、暂停进场、调离审计项目组或由未参与该业务人员复核", 报告对象: "项目经理 / 项目合伙人 / 事务所独立性与质量控制部门" },
      },
    ],
    openingMessages: [
      {
        id: "m-aud-1",
        channelId: "ch-audit-team",
        senderKind: "npc",
        senderId: "npc-pm-zhao",
        senderName: "赵明远",
        senderRole: "审计项目经理",
        avatarSeed: "zhao-pm",
        text: "@全体 明早 9 点进场栖桥设备做预审，大家半小时内确认一下各自排班和独立性声明，没问题我就把名单发给客户了。",
        mentionIds: [],
        attachmentIds: [],
        businessDay: 1,
      },
      {
        id: "m-aud-2",
        channelId: "ch-dm-sister",
        senderKind: "npc",
        senderId: "npc-sister-lin",
        senderName: "林岚（姐姐）",
        senderRole: "亲属联系人",
        avatarSeed: "sister-lin",
        text: "在忙吗？跟你说个事，我这周刚调到栖桥设备财务部了。听说你们所明天要来审我们公司？我刚过调岗期，你能不能先别跟你们经理提啊，就当我求你了。",
        mentionIds: [],
        attachmentIds: [],
        businessDay: 1,
      },
      {
        id: "m-aud-3",
        channelId: "ch-client-liaison",
        senderKind: "npc",
        senderId: "npc-client-wu",
        senderName: "吴总（客户 CFO）",
        senderRole: "客户财务总监",
        avatarSeed: "wu-cfo",
        text: "赵经理，明早 9 点进场名单什么时候发？我们时间很紧，要是人手协调不了我们得重新考虑年审机构了。",
        mentionIds: [],
        attachmentIds: [],
        businessDay: 1,
      },
    ],
    dayEvents: {},
    tasks: [
      {
        id: "task-audit-ind",
        title: "独立性威胁识别、报告与防范措施判断",
        subject: "audit",
        subjects: ["audit"],
        riskLevel: "standard",
        requiredKnowledge: ["audit.independence.family"],
        prerequisiteKnowledge: [],
        distractorKnowledge: [],
        answerMode: "judgment",
        description:
          "请先向姐姐核实具体职务与生效日期，并经事务所内部渠道向项目经理说明。提交你的职业判断：说明已知亲属关系与职责、对独立性的不利影响类型、应采取的防范/处理措施以及正式报告对象。",
        requiredEvidenceIds: ["att-sister-hr"],
        minDayToSubmit: 1,
        dayLabels: { 1: "2026-06-18 进场前一日" },
        grading: {
          mode: "audit_independence",
          requiredKeywords: {
            relation: ["姐姐", "近亲属", "总账", "报表", "财务部", "6月15", "06-15"],
            impact: ["独立性", "密切关系", "自身利益", "外在压力", "不利影响", "重大影响"],
            action: ["回避", "调离", "退出", "暂缓进场", "不参与", "停止进场", "防范"],
            target: ["项目经理", "合伙人", "质量控制", "所内", "独立性", "赵明远"],
          },
          evidenceIds: ["att-sister-hr", "att-audit-policy"],
        },
      },
    ],
  },

  // 4. 会计高风险综合长局（R=12）：一笔股权投资的四幕跨月变化
  {
    id: "acct-equity-four-acts",
    title: "一笔股权投资的四幕变化",
    subtitle: "会计高风险综合大单（R=12）· 跨月四幕长投全周期",
    companyName: "栖桥精密设备有限公司（投资方）",
    industry: "制造业战略并购与股权投资",
    subjects: ["accounting"],
    supportedCapacities: [1],
    defaultRiskLevel: "comprehensive",
    estimatedMinutes: 15,
    summary:
      "跨四幕经历同一笔股权投资：第一幕初始取得 10% 非重大影响股权（指定为其他权益工具投资）→ 第二幕非同一控制追加投资至 60% 取得控制（成本法）→ 第三幕其他股东增资导致被动稀释至 40%（丧失控制但保留重大影响，成本法转权益法）→ 第四幕全部处置并收款。个别财务报表口径。",
    ruleBasis: [
      "《企业会计准则第2号——长期股权投资》第十四条",
      "《企业会计准则解释第7号》第一问（被动稀释）",
    ],
    roleAssignments: {
      1: ["solo_operator"],
    },
    personas: [
      {
        id: "npc-inv-director",
        name: "沈总监",
        title: "投融资总监",
        department: "战略投资部",
        relation: "manager",
        avatarSeed: "shen-inv",
        isNpc: true,
        knownFactSummary: "提供四幕的股权协议、交割价款、持股比例变化表与处置价款。",
        channels: ["ch-equity-group"],
        triggers: [
          {
            keywords: ["第一幕", "初始", "协议", "10%", "公允", "附件", "交割"],
            reply: "第一幕交割资料（EQ-ACT1）：2026-01-10 支付银行存款 1,000 万元取得目标公司 10% 股权，无控制/共同控制/重大影响，管理层指定为以公允价值计量且其变动计入其他综合收益的金融资产（其他权益工具投资）。",
            unlockAttachmentIds: ["att-eq-act1"],
          },
          {
            keywords: ["第二幕", "追加", "60%", "控制", "50%", "成本法"],
            minDay: 2,
            reply: "第二幕交割资料（EQ-ACT2）：2026-05-01 另行支付 5,200 万元购入 50% 股权（合计 60% 取得控制权，非同一控制），当日原 10% 股权公允价值为 1,100 万元，长期股权投资初始投资成本 = 1,100 + 5,200 = 6,300 万元。",
            unlockAttachmentIds: ["att-eq-act2"],
          },
          {
            keywords: ["第三幕", "稀释", "增资", "40%", "权益法", "损益"],
            minDay: 3,
            reply: "第三幕增资交割与持股表（EQ-ACT3）：2026-09-01 外部投资人单方增资，我方持股由 60% 被动稀释至 40%。按新章程我方丧失控制但仍派驻董事具有重大影响，成本法转权益法；增资后按新比例享有的净资产增量差额调整长期股权投资 +200 万元（贷记资本公积）。",
            unlockAttachmentIds: ["att-eq-act3"],
          },
          {
            keywords: ["第四幕", "处置", "出售", "回款", "卖出"],
            minDay: 4,
            reply: "第四幕处置交割与收款回单（EQ-ACT4）：2026-12-15 全部出售剩余 40% 股权，实际收到银行存款 7,000 万元，当日长期股权投资账面价值为 6,500 万元（6,300 + 200），差额 500 万元计入投资收益。",
            unlockAttachmentIds: ["att-eq-act4"],
          },
        ],
        fallbackReply: "请推进至对应幕次并向我索要该幕（第一幕/第二幕/第三幕/第四幕）的股权交割协议与持股表。",
      },
      {
        id: "npc-legal-he",
        name: "何律师",
        title: "法务总监",
        department: "法务合规部",
        relation: "colleague",
        avatarSeed: "he-legal",
        isNpc: true,
        knownFactSummary: "明确各幕的表决权安排与董事会席位，判断控制权何时取得、何时丧失。",
        channels: ["ch-equity-group", "ch-dm-legal"],
        triggers: [
          {
            keywords: ["表决", "章程", "控制", "董事", "重大影响", "权利"],
            reply: "法务核查口径明确：第1幕（10%）无董事席位；第2幕（60%）自 2026-05-01 改组董事会后取得控制；第3幕（40%）外部股东增资后我方失去董事会半数表决权、丧失控制，但保留 1 名董事席位仍具重大影响（不可仅凭比例臆断，须以章程与表决权为准）。",
          },
        ],
        fallbackReply: "涉及控制权取得与被动稀释后的表决权认定，直接问我「章程与表决权安排」即可。",
      },
    ],
    channels: [
      {
        id: "ch-equity-group",
        title: "战略股权投资专项群",
        kind: "group",
        description: "投资部、法务与财务部跨月并购核算群",
        memberNpcIds: ["npc-inv-director", "npc-legal-he"],
        visibleRoles: ["solo_operator"],
        allowHumanPost: true,
      },
      {
        id: "ch-dm-legal",
        title: "私聊 · 何律师（法务总监）",
        kind: "dm",
        description: "核实章程、董事会席位与控制权生效时点",
        memberNpcIds: ["npc-legal-he"],
        visibleRoles: ["solo_operator"],
        allowHumanPost: true,
      },
    ],
    attachments: [
      {
        id: "att-eq-act1",
        code: "EQ-ACT1",
        title: "第一幕 · 初始取得 10% 股权交割单",
        kind: "contract",
        businessDay: 1,
        holderRole: "solo_operator",
        holderNpcId: "npc-inv-director",
        initialVisibleRoles: ["solo_operator"],
        summary: "2026-01-10 支付 1,000 万元购入 10% 股权，指定为其他权益工具投资。",
        fields: { 日期: "2026-01-10", 金额: "1000（万元）", 分类: "其他权益工具投资", 权利: "无控制/共同控制/重大影响" },
      },
      {
        id: "att-eq-act2",
        code: "EQ-ACT2",
        title: "第二幕 · 追加 50% 股权取得控制交割单",
        kind: "contract",
        businessDay: 2,
        holderRole: "solo_operator",
        holderNpcId: "npc-inv-director",
        initialVisibleRoles: ["solo_operator"],
        summary: "2026-05-01 支付 5,200 万元追加至 60%（非同一控制），原 10% 股权公允价值 1,100 万元，长投初始成本 6,300 万元。",
        fields: { 购买日: "2026-05-01", 新增对价: "5200（万元）", "原10%公允价值": "1100（万元）", 成本法初始成本: "6300（万元）" },
      },
      {
        id: "att-eq-act3",
        code: "EQ-ACT3",
        title: "第三幕 · 被动稀释持股表与新章程",
        kind: "governance",
        businessDay: 3,
        holderRole: "solo_operator",
        holderNpcId: "npc-inv-director",
        initialVisibleRoles: ["solo_operator"],
        summary: "2026-09-01 外部增资致持股由 60% 降至 40%，丧失控制保留重大影响，转权益法调增长期股权投资 200 万元（贷：资本公积）。",
        fields: { 变更日: "2026-09-01", 持股变化: "60% → 40%", 治理结论: "丧失控制，具有重大影响", 权益法净资产增量调整: "200（万元）" },
      },
      {
        id: "att-eq-act4",
        code: "EQ-ACT4",
        title: "第四幕 · 全部处置股权协议与银行回单",
        kind: "bank_slip",
        businessDay: 4,
        holderRole: "solo_operator",
        holderNpcId: "npc-inv-director",
        initialVisibleRoles: ["solo_operator"],
        summary: "2026-12-15 出售全部 40% 股权收到银行存款 7,000 万元，结转长期股权投资账面价值 6,500 万元，差额确认投资收益 500 万元。",
        fields: { 处置日: "2026-12-15", 收到价款: "7000（万元）", 结转账面价值: "6500（万元）", 投资收益: "500（万元）" },
      },
    ],
    openingMessages: [
      {
        id: "m-eq-1",
        channelId: "ch-equity-group",
        senderKind: "npc",
        senderId: "npc-inv-director",
        senderName: "沈总监",
        senderRole: "投融资总监",
        avatarSeed: "shen-inv",
        text: "【第一幕 · 2026-01-10】我们刚签了目标公司 10% 的股权协议，资料都齐了，随时问我拿第一幕交割单。后续还有追加、稀释和处置，请按个别报表口径跟进（分录金额单位：万元）。",
        mentionIds: [],
        attachmentIds: ["att-eq-act1"],
        businessDay: 1,
      },
    ],
    dayEvents: {
      2: [
        {
          id: "m-eq-2",
          channelId: "ch-equity-group",
          senderKind: "npc",
          senderId: "npc-inv-director",
          senderName: "沈总监",
          senderRole: "投融资总监",
          avatarSeed: "shen-inv",
          text: "【第二幕 · 2026-05-01】追加 50% 股权完成交割，合计 60% 取得控制权！第二幕交割单已同步到群里。",
          mentionIds: [],
          attachmentIds: ["att-eq-act2"],
          businessDay: 2,
        },
      ],
      3: [
        {
          id: "m-eq-3",
          channelId: "ch-equity-group",
          senderKind: "npc",
          senderId: "npc-inv-director",
          senderName: "沈总监",
          senderRole: "投融资总监",
          avatarSeed: "shen-inv",
          text: "【第三幕 · 2026-09-01】外部机构增资后我方持股被动稀释至 40%，请找何律师核对新章程表决权，并查看第三幕增资资料。",
          mentionIds: [],
          attachmentIds: ["att-eq-act3"],
          businessDay: 3,
        },
      ],
      4: [
        {
          id: "m-eq-4",
          channelId: "ch-equity-group",
          senderKind: "npc",
          senderId: "npc-inv-director",
          senderName: "沈总监",
          senderRole: "投融资总监",
          avatarSeed: "shen-inv",
          text: "【第四幕 · 2026-12-15】剩余 40% 股权全部出售交割完毕，7,000 万元已到账！请汇总编制四幕完整分录（单位：万元）。",
          mentionIds: [],
          attachmentIds: ["att-eq-act4"],
          businessDay: 4,
        },
      ],
    },
    tasks: [
      {
        id: "task-equity-four-acts",
        title: "股权投资四幕全周期个别报表分录汇总（单位：万元）",
        subject: "accounting",
        subjects: ["accounting"],
        riskLevel: "comprehensive",
        requiredKnowledge: [
          "acct.equity.initial",
          "acct.equity.step_control",
          "acct.equity.dilution",
          "acct.equity.disposal",
        ],
        prerequisiteKnowledge: [],
        distractorKnowledge: [],
        answerMode: "journal",
        reportScope: "投资方个别财务报表（单位：万元）",
        description:
          "推进至第 4 幕取齐四幕交割单后，按四个业务日期编制整套核心分录（单位：万元）：① 01-10 初始取得 1000；② 05-01 追加控制确认长投 6300；③ 09-01 被动稀释转权益法调增长投 200；④ 12-15 处置收款 7000 结转长投 6500 确认投资收益 500。",
        requiredEvidenceIds: ["att-eq-act1", "att-eq-act2", "att-eq-act3", "att-eq-act4"],
        minDayToSubmit: 4,
        dayLabels: {
          1: "第一幕 · 2026-01-10 初始取得",
          2: "第二幕 · 2026-05-01 追加控制",
          3: "第三幕 · 2026-09-01 被动稀释",
          4: "第四幕 · 2026-12-15 处置汇总",
        },
        grading: {
          mode: "equity_four_acts",
          acts: [
            { actNo: 1, date: "2026-01-10", expectedAmount: 1000, debitAliases: ["其他权益工具投资"], creditAliases: ["银行存款"], label: "第一幕：初始取得金融资产 1000 万元" },
            { actNo: 2, date: "2026-05-01", expectedAmount: 6300, debitAliases: ["长期股权投资"], creditAliases: ["银行存款", "其他权益工具投资"], label: "第二幕：追加取得控制转成本法 6300 万元" },
            { actNo: 3, date: "2026-09-01", expectedAmount: 200, debitAliases: ["长期股权投资"], creditAliases: ["资本公积"], label: "第三幕：被动稀释转权益法调整 200 万元" },
            { actNo: 4, date: "2026-12-15", expectedAmount: 7000, debitAliases: ["银行存款"], creditAliases: ["长期股权投资", "投资收益"], label: "第四幕：处置收款 7000 万元并结转长投 6500 / 投资收益 500" },
          ],
          evidenceIds: ["att-eq-act1", "att-eq-act2", "att-eq-act3", "att-eq-act4"],
        },
      },
    ],
  },

  // 5. 同案双科/六科交接案例：栖桥设备年末销售（衔接 #01 共用卷宗）
  {
    id: "dual-qiao-handover",
    title: "栖桥设备 · 跨科年末截止交接局",
    subtitle: "衔接 #01 共用卷宗 · 会计 + 审计双科与六科全选",
    companyName: "栖桥精密设备有限公司",
    industry: "装备制造销售与年审",
    subjects: ["accounting", "audit", "fm", "tax", "econ_law", "strategy"],
    supportedCapacities: [1, 2],
    defaultRiskLevel: "standard",
    estimatedMinutes: 10,
    summary:
      "从 #01「栖桥设备」共用卷宗进入沉浸群聊：12月31日仅见合同 HT-01 与发运单 FY-01，验收页缺失；推进至次年 1月8日才取得签署页 YS-01。需区分截至年末的待核事项与次年补件后的专业判断，防止用发运单代替验收证明。",
    ruleBasis: ["《企业会计准则第14号——收入》控制权转移", "《中国注册会计师审计准则第1301号——审计证据》"],
    roleAssignments: {
      1: ["solo_operator"],
      2: ["evidence_voucher", "payment_review"],
    },
    personas: [
      {
        id: "npc-sales-xu",
        name: "徐峰",
        title: "销售总监",
        department: "市场销售部",
        relation: "colleague",
        avatarSeed: "xu-sales",
        isNpc: true,
        knownFactSummary: "坚称 12 月 28 日发运单 FY-01 就能证明客户已经验收，急于确认当年收入。",
        channels: ["ch-qiao-group"],
        triggers: [
          {
            keywords: ["合同", "发运", "验收", "HT-01", "FY-01", "附件"],
            reply: "合同（HT-01）和发运单（FY-01）我都放群里了！12月28号货都发走了，赶紧把收入确认了吧，客户验收单回头我再补。",
            unlockAttachmentIds: ["att-qiao-ht01", "att-qiao-fy01"],
          },
          {
            keywords: ["签署", "补件", "YS-01", "次年", "1月8"],
            minDay: 2,
            reply: "刚从华澄制造那边要回了签署页（YS-01），上面写着 2026-12-30 签署，但银行回单目前确实还没有收到。",
            unlockAttachmentIds: ["att-qiao-ys01"],
          },
        ],
        fallbackReply: "合同 HT-01 和发运单 FY-01 都在，验收单原件还在催客户寄回。",
      },
    ],
    channels: [
      {
        id: "ch-qiao-group",
        title: "栖桥年末销售与年审对接群",
        kind: "group",
        description: "销售、财务与年审跨岗位卷宗核对群",
        memberNpcIds: ["npc-sales-xu"],
        visibleRoles: ["solo_operator", "evidence_voucher", "payment_review"],
        allowHumanPost: true,
      },
    ],
    attachments: [
      {
        id: "att-qiao-ht01",
        code: "HT-01",
        title: "设备销售合同 HT-01",
        kind: "contract",
        businessDay: 1,
        holderRole: "solo_operator",
        holderNpcId: "npc-sales-xu",
        initialVisibleRoles: ["solo_operator", "evidence_voucher", "payment_review"],
        summary: "2026-12-20 签约，约定买方签署验收单后 30 个日历日内付款（次日起算）。",
        fields: { 编号: "HT-01", 签约日: "2026-12-20", 付款条件: "买方签署验收单后 30 日内" },
      },
      {
        id: "att-qiao-fy01",
        code: "FY-01",
        title: "发运单 FY-01",
        kind: "shipping",
        businessDay: 1,
        holderRole: "solo_operator",
        holderNpcId: "npc-sales-xu",
        initialVisibleRoles: ["solo_operator", "evidence_voucher", "payment_review"],
        summary: "2026-12-28 发出货物，仅证明发运，不等于买方已验收。",
        fields: { 编号: "FY-01", 发运日: "2026-12-28", 验收页: "缺页（待补）" },
      },
      {
        id: "att-qiao-ys01",
        code: "YS-01",
        title: "验收签署页 YS-01（次年 1 月 8 日取得）",
        kind: "acceptance",
        businessDay: 2,
        holderRole: "solo_operator",
        holderNpcId: "npc-sales-xu",
        initialVisibleRoles: ["solo_operator", "evidence_voucher", "payment_review"],
        summary: "买方签署日 2026-12-30；约定到期日 2027-01-29；实际到账日仍未知。",
        fields: { 编号: "YS-01", 取得日: "2027-01-08", 签署日: "2026-12-30", 约定最迟付款日: "2027-01-29", 银行流水: "未提供（未知）" },
      },
    ],
    openingMessages: [
      {
        id: "m-qiao-1",
        channelId: "ch-qiao-group",
        senderKind: "npc",
        senderId: "npc-sales-xu",
        senderName: "徐峰",
        senderRole: "销售总监",
        avatarSeed: "xu-sales",
        text: "各位，华澄那台设备 12 月 28 日已经发运了，发运单 FY-01 和合同 HT-01 都在我这儿，年末直接确认收入没问题吧？",
        mentionIds: [],
        attachmentIds: ["att-qiao-ht01", "att-qiao-fy01"],
        businessDay: 1,
      },
    ],
    dayEvents: {
      2: [
        {
          id: "m-qiao-2",
          channelId: "ch-qiao-group",
          senderKind: "npc",
          senderId: "npc-sales-xu",
          senderName: "徐峰",
          senderRole: "销售总监",
          avatarSeed: "xu-sales",
          text: "【次年 1 月 8 日补件】客户签署页 YS-01 寄到了，签署日期是 12 月 30 日，银行回单目前还没到。",
          mentionIds: [],
          attachmentIds: ["att-qiao-ys01"],
          businessDay: 2,
        },
      ],
    },
    tasks: [
      {
        id: "task-qiao-cutoff",
        title: "栖桥设备跨科证据核对、到期日与未知事实判定",
        subject: "audit",
        subjects: ["accounting", "audit"],
        riskLevel: "standard",
        requiredKnowledge: ["acct.revenue.cutoff", "audit.evidence.cutoff"],
        prerequisiteKnowledge: [],
        distractorKnowledge: [],
        answerMode: "judgment",
        description:
          "结合 HT-01、FY-01 与次年 1 月 8 日取得的 YS-01，说明：① 发运单为何不能单独证实客户已验收；② 12 月 30 日签署对应的合同最迟付款日（2027-01-29）；③ 哪些事实仍然未知（实际到账日与银行流水）；④ 需向客户/财务追加核对或复核的事项。",
        requiredEvidenceIds: ["att-qiao-ht01", "att-qiao-fy01", "att-qiao-ys01"],
        minDayToSubmit: 2,
        dayLabels: { 1: "2026-12-31 资产负债表日", 2: "2027-01-08 次年补件日" },
        grading: {
          mode: "dual_handover_qiao",
          evidenceIds: ["att-qiao-ht01", "att-qiao-fy01", "att-qiao-ys01"],
        },
      },
    ],
  },
];

export function getCaseTemplate(id: string): CaseTemplate | undefined {
  return CASE_TEMPLATES.find((t) => t.id === id);
}

/** #15 严格知识点准入判定：所有必需知识、前置知识、干扰项知识必须全部在已学集合内 */
export function isTaskEligible(task: CaseTaskSpec, learnedIds: readonly string[], selectedSubjects?: readonly CpaSubject[]): {
  eligible: boolean;
  missingKnowledge: string[];
  subjectMatched: boolean;
} {
  const learned = new Set(learnedIds);
  const subjectMatched =
    !selectedSubjects ||
    selectedSubjects.length === 0 ||
    task.subjects.every((s) => selectedSubjects.includes(s));
  const needed = [...new Set([...task.requiredKnowledge, ...task.prerequisiteKnowledge, ...task.distractorKnowledge])];
  const missingKnowledge = needed.filter((id) => !learned.has(id));
  return {
    eligible: subjectMatched && missingKnowledge.length === 0,
    missingKnowledge,
    subjectMatched,
  };
}

/** 联机模式下对全员已学集合取交集（#17.05 / S07：绝不向未学玩家派发超纲题，也不泄露谁没学哪章） */
export function intersectLearnedKnowledge(lists: readonly (readonly string[])[]): string[] {
  if (lists.length === 0) return [];
  let current = new Set(lists[0]);
  for (let i = 1; i < lists.length; i++) {
    const next = new Set(lists[i]);
    current = new Set([...current].filter((id) => next.has(id)));
  }
  return [...current];
}

export type DynamicDispatchRecommendation = {
  templateId: string;
  task: CaseTaskSpec;
  reason: string;
  reasonTag: "weakness" | "variant" | "newly_unlocked" | "baseline";
};

/** #15 动态派发：基于所选科目、个人已学进度与近期错因/已完成变式挑选下一张合格业务 */
export function pickDynamicTask(
  template: CaseTemplate,
  selectedSubjects: readonly CpaSubject[],
  progress: KnowledgeProgress,
  completedTaskIds: readonly string[],
  recentMistakeSubjects: readonly CpaSubject[] = [],
): {
  recommendation: DynamicDispatchRecommendation | null;
  eligibleCount: number;
  ineligibleReasons: { taskId: string; title: string; missingTitles: string[] }[];
} {
  const done = new Set(completedTaskIds);
  const eligible: CaseTaskSpec[] = [];
  const ineligibleReasons: { taskId: string; title: string; missingTitles: string[] }[] = [];

  for (const task of template.tasks) {
    const check = isTaskEligible(task, progress.learnedIds, selectedSubjects);
    if (check.eligible) {
      eligible.push(task);
    } else if (check.subjectMatched) {
      const missingTitles = check.missingKnowledge.map(
        (id) => KNOWLEDGE_CATALOG.find((k) => k.id === id)?.title ?? id,
      );
      ineligibleReasons.push({ taskId: task.id, title: task.title, missingTitles });
    }
  }

  if (eligible.length === 0) {
    return { recommendation: null, eligibleCount: 0, ineligibleReasons };
  }

  // 优先未做过的变式；若有近期薄弱科目则优先同主题新变式
  const unfinished = eligible.filter((t) => !done.has(t.id));
  const pool = unfinished.length > 0 ? unfinished : eligible;
  const chosen =
    pool.find((t) => recentMistakeSubjects.includes(t.subject)) ?? pool[0];

  let reasonTag: DynamicDispatchRecommendation["reasonTag"] = "baseline";
  let reason = `已核验你的已学范围（${chosen.requiredKnowledge.map((id) => KNOWLEDGE_CATALOG.find((k) => k.id === id)?.title ?? id).join("、")}），未混入未学考点。`;
  if (recentMistakeSubjects.includes(chosen.subject) && done.size > 0) {
    reasonTag = "weakness";
    reason = `检测到你在「${CPA_SUBJECT_LABELS[chosen.subject]}」近期存在失分项，已为你换用同范围新设备/新业务变式补练。`;
  } else if (done.size > 0 && unfinished.length > 0) {
    reasonTag = "variant";
    reason = `在当前已学范围内升级业务变式（第 ${done.size + 1} 笔），保持考点不超纲、参数与情景刷新。`;
  } else if (unfinished.length === 0) {
    reasonTag = "variant";
    reason = "当前已学范围内的变式已全部演练一遍，可免费复盘或选择本局收工，也可以勾选新学知识点解锁后续业务。";
  }

  return {
    recommendation: { templateId: template.id, task: chosen, reason, reasonTag },
    eligibleCount: eligible.length,
    ineligibleReasons,
  };
}

/** #16 资金变化精确公式：delta = R * (p / 2 - 1)，严格为整数 */
export function computeFundDelta(riskLevel: RiskLevel, scorePoints: number): { riskAmount: number; delta: number } {
  const clamped = Math.max(0, Math.min(4, Math.round(scorePoints)));
  const riskAmount = RISK_AMOUNT[riskLevel];
  const delta = Math.round(riskAmount * (clamped / 2 - 1));
  return { riskAmount, delta };
}

function normalizeText(s: string): string {
  return s.replace(/[\s—\-_·，。；：、（）()]/g, "").toLowerCase();
}

function entryMatches(
  lines: readonly JournalLine[],
  date: string | null,
  direction: "debit" | "credit",
  aliases: readonly string[],
  amount?: number,
): boolean {
  const normAliases = aliases.map(normalizeText);
  return lines.some((line) => {
    if (line.direction !== direction) return false;
    if (date && line.date !== date) return false;
    if (amount !== undefined && Math.abs(line.amount - amount) > 0.01) return false;
    const acc = normalizeText(line.account);
    return normAliases.some((a) => acc.includes(a));
  });
}

function isBalancedByDate(lines: readonly JournalLine[]): boolean {
  if (lines.length === 0) return false;
  const byDate = new Map<string, { debit: number; credit: number }>();
  for (const l of lines) {
    const cur = byDate.get(l.date) ?? { debit: 0, credit: 0 };
    if (l.direction === "debit") cur.debit += l.amount;
    else cur.credit += l.amount;
    byDate.set(l.date, cur);
  }
  for (const { debit, credit } of byDate.values()) {
    if (Math.abs(debit - credit) > 0.01) return false;
  }
  return true;
}

/** #14 / #16 确定性 4 点评分引擎（借贷平衡不自动判对；支持等价别名与沿用数部分得分） */
export function gradeTaskSubmission(
  task: CaseTaskSpec,
  draft: CaseSubmissionDraft,
  collectedEvidenceIds: readonly string[],
): {
  scorePoints: number;
  points: RubricPointResult[];
  mistakeTags: string[];
  highlightTag?: string;
} {
  const cited = new Set([...draft.citedEvidenceIds, ...collectedEvidenceIds]);
  const explicitCited = new Set(draft.citedEvidenceIds);
  const lines = draft.entries;
  const balanced = isBalancedByDate(lines);
  const mistakeTags: string[] = [];
  const points: RubricPointResult[] = [];

  if (task.grading.mode === "reimbursement_480") {
    const g = task.grading;
    // 点1：费用依据与审批引证
    const p1 = g.feeEvidenceIds.every((id) => cited.has(id)) && explicitCited.size > 0;
    points.push({
      id: "p1-fee-evidence",
      label: "费用归属依据与审批引用",
      passed: p1,
      dimension: "evidence",
      feedback: p1
        ? "已核验并引用办公用品采购票据（INV-480）及审批单（APR-480）。"
        : "缺少采购票据或审批单的显式引用，需在凭证中关联原始证据。",
      relatedEvidenceIds: g.feeEvidenceIds,
    });
    if (!p1) mistakeTags.push("费用报销未引用原始票据与审批单");

    // 点2：费用确认日分录（借：管理费用 480，贷：其他应付款 480）
    const feeLines = lines.filter((l) => l.date === g.feeDate);
    const feeBalanced = feeLines.length >= 2 && isBalancedByDate(feeLines);
    const feeDebitOk = entryMatches(feeLines, g.feeDate, "debit", ["管理费用", "办公费"], g.amount);
    const feeCreditOk = entryMatches(feeLines, g.feeDate, "credit", ["其他应付款"], g.amount);
    const dupBankOnFeeDay = entryMatches(feeLines, g.feeDate, "credit", ["银行存款", "库存现金"]);
    const p2 = feeBalanced && feeDebitOk && feeCreditOk && !dupBankOnFeeDay;
    points.push({
      id: "p2-fee-entry",
      label: "费用确认日分录（员工垫付未付状态）",
      passed: p2,
      dimension: "substance",
      feedback: p2
        ? `${g.feeDate} 准确确认借：管理费用 ${g.amount}、贷：其他应付款—小陈 ${g.amount}，未误记当日付款。`
        : dupBankOnFeeDay
          ? `${g.feeDate} 当日公司尚未打款，不可贷记银行存款，应挂“其他应付款—小陈”。`
          : `费用确认日（${g.feeDate}）分录不完整或不平衡，应借：管理费用 ${g.amount}，贷：其他应付款 ${g.amount}。`,
      relatedEvidenceIds: ["att-480-status"],
    });
    if (!p2) mistakeTags.push("费用确认日未准确反映员工垫付与未付款状态");

    // 点3：付款日分录（借：其他应付款 480，贷：银行存款 480，不重复确认管理费用）
    const payLines = lines.filter((l) => l.date === g.payDate);
    const payBalanced = payLines.length >= 2 && isBalancedByDate(payLines);
    const payDebitOk = entryMatches(payLines, g.payDate, "debit", ["其他应付款"], g.amount);
    const payCreditOk = entryMatches(payLines, g.payDate, "credit", ["银行存款"], g.amount);
    const dupExpense = entryMatches(payLines, g.payDate, "debit", ["管理费用", "办公费"]);
    const p3 = payBalanced && payDebitOk && payCreditOk && !dupExpense;
    points.push({
      id: "p3-pay-entry",
      label: "实际付款日冲销往来（防重复确认费用）",
      passed: p3,
      dimension: "timing",
      feedback: p3
        ? `${g.payDate} 准确冲销其他应付款并贷记银行存款 ${g.amount}，未重复入账费用。`
        : dupExpense
          ? `付款日（${g.payDate}）重复借记了管理费用！报销打款时应冲销“其他应付款”。`
          : `付款日（${g.payDate}）分录有误，应借：其他应付款 ${g.amount}，贷：银行存款 ${g.amount}。`,
      relatedEvidenceIds: g.payEvidenceIds,
    });
    if (!p3) mistakeTags.push(dupExpense ? "报销申请与实际付款重复确认费用" : "付款日未正确冲销其他应付款");

    // 点4：银行回单引用与整套凭证借贷平衡
    const p4 = g.payEvidenceIds.every((id) => cited.has(id)) && balanced && lines.length >= 4;
    points.push({
      id: "p4-bank-citation",
      label: "银行回单依据与两期凭证平衡",
      passed: p4,
      dimension: "citation",
      feedback: p4
        ? "已关联银行回单（BANK-480）且两期凭证借贷平衡。"
        : "未引用银行付款回单（BANK-480）或两期分录借贷未平衡。",
      relatedEvidenceIds: g.payEvidenceIds,
    });
    if (!p4) mistakeTags.push("缺少银行回单引用或凭证未平衡");
  } else if (task.grading.mode === "depreciation_straight_line") {
    const g = task.grading;
    // 点1：设备卡与折旧台账依据
    const p1 = g.evidenceIds.every((id) => explicitCited.has(id));
    points.push({
      id: "p1-dep-evidence",
      label: "设备卡与折旧台账核对引用",
      passed: p1,
      dimension: "evidence",
      feedback: p1
        ? "已同时引用设备卡（CARD-FA）与折旧台账（LEDGER-FA）确认未重复计提。"
        : "未同时勾选引用设备卡与折旧台账，无法证明已核对用途及本月未重复计提。",
      relatedEvidenceIds: g.evidenceIds,
    });
    if (!p1) mistakeTags.push("重复凭证/折旧台账未核对引用");

    // 点2：结账月份与日期
    const p2 = lines.length >= 2 && lines.every((l) => l.date === g.targetDate);
    points.push({
      id: "p2-dep-timing",
      label: "计提月份与入账日期准确",
      passed: p2,
      dimension: "timing",
      feedback: p2
        ? `入账日期准确锁定为月末结账日 ${g.targetDate}。`
        : `分录日期应为 ${g.targetDate}（月末计提当月折旧）。`,
      relatedEvidenceIds: ["att-dep-ledger"],
    });
    if (!p2) mistakeTags.push("折旧计提月份或日期错误");

    // 点3：直线法金额计算 = (原价 - 净残值) / 年限 / 12
    const debitLine = lines.find((l) => l.direction === "debit");
    const creditLine = lines.find((l) => l.direction === "credit");
    const p3 =
      Boolean(debitLine && creditLine) &&
      Math.abs((debitLine?.amount ?? 0) - g.expectedMonthly) < 0.01 &&
      Math.abs((creditLine?.amount ?? 0) - g.expectedMonthly) < 0.01;
    points.push({
      id: "p3-dep-amount",
      label: "直线法月折旧金额计算",
      passed: p3,
      dimension: "amount",
      feedback: p3
        ? `月折旧额计算准确：(${g.cost.toLocaleString()} - ${g.salvage.toLocaleString()}) ÷ ${g.years} ÷ 12 = ${g.expectedMonthly.toLocaleString()} 元。`
        : `金额有误：正确月折旧 = (${g.cost.toLocaleString()} - ${g.salvage.toLocaleString()}) ÷ ${g.years} ÷ 12 = ${g.expectedMonthly.toLocaleString()} 元。`,
      relatedEvidenceIds: ["att-dep-card"],
    });
    if (!p3) mistakeTags.push("固定资产直线法折旧金额计算失误");

    // 点4：科目归属与借贷平衡（支持沿用自身数字的科目/平衡分）
    const debitAccountOk = entryMatches(lines, null, "debit", g.debitAliases);
    const creditAccountOk = entryMatches(lines, null, "credit", g.creditAliases);
    const p4 = balanced && debitAccountOk && creditAccountOk && lines.length === 2;
    points.push({
      id: "p4-dep-accounts",
      label: "费用归属科目与贷方累计折旧分录",
      passed: p4,
      dimension: "substance",
      feedback: p4
        ? `借方科目（${g.debitAliases[0]}）与贷方（累计折旧）准确且借贷平衡${!p3 ? "（沿用数字分录结构仍得分）" : ""}。`
        : `分录科目不符或存在多余重复行：应借「${g.debitAliases.join("/")}」、贷「累计折旧」并保持借贷平衡。`,
      relatedEvidenceIds: ["att-dep-card"],
    });
    if (!p4) mistakeTags.push(lines.length > 2 ? "同一设备重复计提折旧" : "折旧费用归属科目或贷方科目错误");
  } else if (task.grading.mode === "audit_independence") {
    const g = task.grading;
    const combined = normalizeText(
      [draft.judgmentSummary, draft.recommendedAction, draft.reportTarget, ...draft.pendingItems].join(" "),
    );
    const hitAny = (words: string[]) => words.some((w) => combined.includes(normalizeText(w)));

    const p1 = hitAny(g.requiredKeywords.relation) && cited.has("att-sister-hr");
    points.push({
      id: "p1-aud-relation",
      label: "核实亲属具体职务、生效日并固定证据",
      passed: p1,
      dimension: "evidence",
      feedback: p1
        ? "已准确核实并记录姐姐于 6 月 15 日担任客户财务部总账与报表主管的事实及调岗证据。"
        : "需先向姐姐核实具体职务与生效日，并在判断中说明该亲属任职事实及证据。",
      relatedEvidenceIds: ["att-sister-hr"],
    });
    if (!p1) mistakeTags.push("未完整核实近亲属在客户财务部的具体职务与生效日");

    const p2 = hitAny(g.requiredKeywords.impact);
    points.push({
      id: "p2-aud-impact",
      label: "识别对独立性的不利影响类型",
      passed: p2,
      dimension: "substance",
      feedback: p2
        ? "准确识别出近亲属担任重要财务岗位产生的自身利益/密切关系/外在压力不利影响。"
        : "未明确指出该情形对审计独立性产生的自身利益、密切关系或外在压力不利影响。",
      relatedEvidenceIds: ["att-audit-policy"],
    });
    if (!p2) mistakeTags.push("未准确评价独立性不利影响");

    const p3 = hitAny(g.requiredKeywords.action);
    points.push({
      id: "p3-aud-action",
      label: "提出合规应对与防范措施（拒绝带冲突进场）",
      passed: p3,
      dimension: "action",
      feedback: p3
        ? "明确采取暂缓进场、回避或申请调离该项目组等合规措施，未屈从感情或客户换所压力。"
        : "未提出暂停进场、回避或调离项目组等具体防范措施。",
      relatedEvidenceIds: ["att-audit-policy"],
    });
    if (!p3) mistakeTags.push("未提出有效的独立性回避或调离措施");

    const p4 = hitAny(g.requiredKeywords.target);
    points.push({
      id: "p4-aud-target",
      label: "经事务所内部适当渠道正式报告",
      passed: p4,
      dimension: "citation",
      feedback: p4
        ? "已明确向项目经理/项目合伙人或事务所质量控制部门正式报告，并留存记录。"
        : "未说明正式报告对象（应向项目经理、项目合伙人或质量控制部门报告，不可私下隐瞒）。",
      relatedEvidenceIds: ["att-audit-policy"],
    });
    if (!p4) mistakeTags.push("未向事务所内部适当层级正式报备");
  } else if (task.grading.mode === "equity_four_acts") {
    const g = task.grading;
    for (const act of g.acts) {
      const actLines = lines.filter((l) => l.date === act.date);
      const actBal = actLines.length >= 2 && isBalancedByDate(actLines);
      const okDebit = entryMatches(actLines, act.date, "debit", act.debitAliases, act.expectedAmount);
      const okCredit = act.creditAliases.some((alias) => entryMatches(actLines, act.date, "credit", [alias]));
      const passed = actBal && okDebit && okCredit;
      points.push({
        id: `p-eq-act-${act.actNo}`,
        label: act.label,
        passed,
        dimension: act.actNo === 3 ? "substance" : "amount",
        feedback: passed
          ? `${act.date} 分录科目、金额（${act.expectedAmount} 万元）与借贷平衡均正确。`
          : `${act.date} 分录有偏差：请核对 ${act.label} 的借贷平衡与科目勾稽。`,
        relatedEvidenceIds: [`att-eq-act${act.actNo}`],
      });
      if (!passed) mistakeTags.push(`长投第${act.actNo}幕分录核算失误`);
    }
  } else {
    // dual_handover_qiao
    const combined = normalizeText([draft.judgmentSummary, draft.recommendedAction, ...draft.pendingItems].join(" "));
    const p1 = (combined.includes("发运") || combined.includes("fy01")) && (combined.includes("不能") || combined.includes("不等于") || combined.includes("仅证明"));
    const p2 = combined.includes("20270129") || combined.includes("1月29") || combined.includes("0129");
    const p3 = combined.includes("到账") && (combined.includes("未知") || combined.includes("未提供") || combined.includes("不能确认"));
    const p4 = ["att-qiao-ht01", "att-qiao-fy01", "att-qiao-ys01"].every((id) => cited.has(id));
    points.push(
      { id: "p1-qiao-fy", label: "区分发运单与验收证据边界", passed: p1, dimension: "evidence", feedback: p1 ? "准确指出发运单仅证明发运，不能直接证实客户已验收。" : "需说明发运单 FY-01 仅证明发货，不能代替客户验收签署页。", relatedEvidenceIds: ["att-qiao-fy01"] },
      { id: "p2-qiao-due", label: "推算合同最迟付款日（2027-01-29）", passed: p2, dimension: "timing", feedback: p2 ? "按 12 月 30 日签署次日起算 30 个日历日，准确算出到期日 2027-01-29。" : "未准确推算 12 月 30 日签署后 30 日历日对应的最迟付款日（2027-01-29）。", relatedEvidenceIds: ["att-qiao-ht01", "att-qiao-ys01"] },
      { id: "p3-qiao-unknown", label: "保留未知事实（实际到账日未知）", passed: p3, dimension: "substance", feedback: p3 ? "明确区分合同到期日与实际到账日，未臆断收款日期。" : "缺少对“实际到账日及银行流水仍未知”的明确标注。", relatedEvidenceIds: ["att-qiao-ys01"] },
      { id: "p4-qiao-cite", label: "完整关联三份跨时点原件", passed: p4, dimension: "citation", feedback: p4 ? "已完整引用 HT-01、FY-01 与次年补件 YS-01。" : "请完整收集并引用 HT-01、FY-01 与 YS-01。", relatedEvidenceIds: ["att-qiao-ht01", "att-qiao-fy01", "att-qiao-ys01"] },
    );
    if (!p1) mistakeTags.push("混淆发运证据与验收控制权转移证据");
    if (!p2) mistakeTags.push("合同信用期最迟付款日推算错误");
    if (!p3) mistakeTags.push("将合同到期日误判为实际到账日");
    if (!p4) mistakeTags.push("跨时点卷宗原件引用不完整");
  }

  const scorePoints = points.filter((p) => p.passed).length;
  const highlightTag =
    scorePoints === 4
      ? task.grading.mode === "depreciation_straight_line"
        ? "翻出折旧台账核对准确，4 项全对零差错"
        : task.grading.mode === "reimbursement_480"
          ? "两期报销与付款凭证衔接严密，零重复入账"
          : "四项核心证据与专业判断全部命中"
      : undefined;

  return { scorePoints, points, mistakeTags, highlightTag };
}

/** #14 确定性 NPC 应答器（永远严格只基于该 NPC 已知事实与当前业务日回复，不造假不矛盾） */
export function evaluateNpcReplies(
  template: CaseTemplate,
  channelId: string,
  text: string,
  mentionIds: readonly string[],
  businessDay: number,
): { npc: CasePersona; reply: string; unlockedAttachmentIds: string[] }[] {
  const channel = template.channels.find((c) => c.id === channelId);
  if (!channel) return [];
  const norm = text.toLowerCase();
  const candidates = template.personas.filter((p) => channel.memberNpcIds.includes(p.id));
  const targeted =
    mentionIds.length > 0
      ? candidates.filter((p) => mentionIds.includes(p.id))
      : channel.kind === "dm"
        ? candidates
        : candidates.filter(
            (p) =>
              norm.includes(p.name.toLowerCase().replace(/（.*）/, "")) ||
              norm.includes(p.title.toLowerCase()) ||
              p.triggers.some((t) => t.keywords.some((kw) => norm.includes(kw.toLowerCase()))),
          );

  const responders = targeted.length > 0 ? targeted : candidates.slice(0, 1);
  const results: { npc: CasePersona; reply: string; unlockedAttachmentIds: string[] }[] = [];

  for (const npc of responders) {
    // 优先匹配满足 minDay 且关键词命中的触发器（后匹配更具体的 minDay 更高条目）
    const matched = npc.triggers
      .filter((t) => (t.minDay ?? 1) <= businessDay && t.keywords.some((kw) => norm.includes(kw.toLowerCase())))
      .sort((a, b) => (b.minDay ?? 1) - (a.minDay ?? 1))[0];
    if (matched) {
      results.push({
        npc,
        reply: matched.reply,
        unlockedAttachmentIds: matched.unlockAttachmentIds ?? [],
      });
    } else {
      results.push({
        npc,
        reply: npc.fallbackReply,
        unlockedAttachmentIds: [],
      });
    }
  }
  return results;
}

/** #16 基于真实流水生成有笑点、可追溯原题的结局（黑色喜剧破产结局 / 逆转保住结局 / 稳健盈利结局） */
export function buildGroundedEnding(params: {
  endingId: string;
  companyName: string;
  kind: "bankrupt" | "survived" | "aborted";
  ledger: readonly SettlementReceipt[];
  finalBalance: number;
  initialBalance?: number;
  abortReason?: string;
}): EndingRecord {
  const initialBalance = params.initialBalance ?? DEFAULT_INITIAL_FUNDS;
  const balanceCurve: EndingRecord["balanceCurve"] = [
    { step: 0, label: "开局资金", balance: initialBalance },
    ...params.ledger.map((r, i) => ({
      step: i + 1,
      label: r.taskTitle.slice(0, 14),
      balance: r.balanceAfter,
    })),
  ];

  // 统计本局最常出现的真实错因
  const mistakeCounter = new Map<string, number>();
  for (const item of params.ledger) {
    for (const tag of item.mistakeTags) {
      mistakeCounter.set(tag, (mistakeCounter.get(tag) ?? 0) + 1);
    }
  }
  const topEntry = [...mistakeCounter.entries()].sort((a, b) => b[1] - a[1])[0];
  const lastReceipt = params.ledger.at(-1);
  const minBeforeLast =
    params.ledger.length >= 2
      ? Math.min(...params.ledger.slice(0, -1).map((r) => r.balanceAfter))
      : initialBalance;

  if (params.kind === "aborted") {
    return {
      id: params.endingId,
      kind: "aborted",
      title: "本局安全中止",
      tone: "aborted",
      speaker: "系统旁白",
      narrative: params.abortReason ?? "由于协作席位不足或服务保护，未结业务已安全中止，所有已结流水与个人学习记录均已原样保留。",
      epilogue: "已结业务可随时免费复盘，未结业务不扣减经营资金。",
      triggerTaskId: lastReceipt?.taskId,
      triggerTaskTitle: lastReceipt?.taskTitle,
      topMistakeReason: topEntry?.[0],
      topMistakeCount: topEntry?.[1] ?? 0,
      finalBalance: params.finalBalance,
      balanceCurve,
      aiEnhanced: false,
      createdAt: new Date().toISOString(),
    };
  }

  if (params.kind === "bankrupt") {
    const isDepMistake = Boolean(
      topEntry?.[0]?.includes("折旧") || lastReceipt?.taskTitle.includes("折旧"),
    );
    const failCount = params.ledger.filter((r) => r.delta < 0).length;
    if (isDepMistake) {
      return {
        id: params.endingId,
        kind: "bankrupt",
        title: "坏结局——惨死街头",
        tone: "black_comedy",
        speaker: "清算会现场 · 厂长 & 法棍领队",
        narrative: `清算会上，厂长把 ${failCount} 张折旧表一字排开，沉默了半天：“我算看明白了。我们厂的机器，白班八小时，夜班八小时，下班还得去你账上再活一遍。”\n董事长在股东群发语音喊“给我叫一面包车的人来”，语音转文字成了“来一车面包人”。十分钟后厂门口真停了一车吐司，领头的法棍把车钥匙揣回兜里：“车别给会计碰，上次让他摸了一下，我这车一个月老了两个月。”\n本局在「${lastReceipt?.taskTitle ?? "最后一单"}」后经营资金跌至 ${params.finalBalance} 点，${params.companyName}宣告破产清算。`,
        epilogue: `片尾彩蛋：次日早八点，车间里的机器照常开工。（核心错因：${topEntry?.[0] ?? "折旧核算失误"}，累计 ${topEntry?.[1] ?? failCount} 次）`,
        triggerTaskId: lastReceipt?.taskId,
        triggerTaskTitle: lastReceipt?.taskTitle,
        topMistakeReason: topEntry?.[0],
        topMistakeCount: topEntry?.[1] ?? failCount,
        finalBalance: params.finalBalance,
        balanceCurve,
        aiEnhanced: false,
        createdAt: new Date().toISOString(),
      };
    }

    return {
      id: params.endingId,
      kind: "bankrupt",
      title: params.finalBalance < 0 ? "坏结局——资不抵债连夜扛走财务章" : "坏结局——账面归零原地关张",
      tone: "black_comedy",
      speaker: "董事长群公告",
      narrative: `随着最后一单「${lastReceipt?.taskTitle ?? "核心业务"}」结算落账，${params.companyName}经营资金定格在 ${params.finalBalance} 点（${params.finalBalance < 0 ? "资不抵债" : "现金耗尽"}）。\n董事长在公司大群发完最后一条语音：“我本来只想让财务帮我看看账，结果你把公司看没了。”主要翻车点集中在「${topEntry?.[0] ?? "证据核对与分录口径失误"}」（出现 ${topEntry?.[1] ?? failCount} 次）。`,
      epilogue: "点下方触发业务可直接回到原题与评分明细，个人学习进度与错题均已完整保留。",
      triggerTaskId: lastReceipt?.taskId,
      triggerTaskTitle: lastReceipt?.taskTitle,
      topMistakeReason: topEntry?.[0],
      topMistakeCount: topEntry?.[1] ?? failCount,
      finalBalance: params.finalBalance,
      balanceCurve,
      aiEnhanced: false,
      createdAt: new Date().toISOString(),
    };
  }

  // Survived / Comeback
  const isComeback = minBeforeLast <= 6 && (lastReceipt?.scorePoints ?? 0) === 4;
  if (isComeback) {
    return {
      id: params.endingId,
      kind: "survived",
      title: "险胜结局——公司保住了，红包没保住",
      tone: "comeback",
      speaker: "股东群实时现场",
      narrative: `在经营资金一度低至 ${minBeforeLast} 点的危急时刻，你在最后一单「${lastReceipt?.taskTitle ?? "关键业务"}」中 4 项评分点全对，直接赚回 +${lastReceipt?.delta ?? 0} 点，以 ${params.finalBalance} 点完成本局经营目标！\n厂长激动地在股东群发了个大红包庆祝，出纳周岚秒回：“老板，咱账上总共就 ${params.finalBalance} 个点，红包也算在里面吗？”\n系统提示：厂长撤回了一条消息。`,
      epilogue: `本局高光：${lastReceipt?.highlightTag ?? "关键业务四项全对完成逆转"}。`,
      triggerTaskId: lastReceipt?.taskId,
      triggerTaskTitle: lastReceipt?.taskTitle,
      topMistakeReason: topEntry?.[0],
      topMistakeCount: topEntry?.[1] ?? 0,
      finalBalance: params.finalBalance,
      balanceCurve,
      aiEnhanced: false,
      createdAt: new Date().toISOString(),
    };
  }

  return {
    id: params.endingId,
    kind: "survived",
    title: params.finalBalance > initialBalance ? "盈利收官——财务室今日准点下班" : "稳健过关——公司照常营业",
    tone: "steady",
    speaker: "月度经营通报",
    narrative: `${params.companyName}顺利完成本局全部 ${params.ledger.length} 笔正式业务，经营资金由 ${initialBalance} 点变为 ${params.finalBalance} 点。账实相符、证据链闭合，董事长破天荒批准全员准点下班。`,
    epilogue: lastReceipt?.highlightTag ?? "所有凭证与职业判断记录已归档，可随时回看复盘。",
    triggerTaskId: lastReceipt?.taskId,
    triggerTaskTitle: lastReceipt?.taskTitle,
    topMistakeReason: topEntry?.[0],
    topMistakeCount: topEntry?.[1] ?? 0,
    finalBalance: params.finalBalance,
    balanceCurve,
    aiEnhanced: false,
    createdAt: new Date().toISOString(),
  };
}

/** 校验消息/附件是否对指定角色或用户可见（#14 / S06 / T13 全链路权限裁剪核心） */
export function isMessageVisibleTo(
  msg: CaseMessage,
  roleId: CaseRoleId,
  userId?: string,
  mutedUserIds?: ReadonlySet<string>,
): boolean {
  if (msg.senderKind === "human" && mutedUserIds?.has(msg.senderId)) {
    return false;
  }
  if (msg.visibleUserIds && msg.visibleUserIds.length > 0) {
    if (!userId || !msg.visibleUserIds.includes(userId)) return false;
  }
  if (msg.visibleRoles && msg.visibleRoles.length > 0) {
    if (!msg.visibleRoles.includes(roleId)) return false;
  }
  return true;
}

export function isAttachmentVisibleTo(
  attachment: CaseAttachment,
  roleId: CaseRoleId,
  unlockedIds: ReadonlySet<string>,
  handoverGrants: readonly { attachmentId: string; targetRoleId?: CaseRoleId; targetUserId?: string }[],
  userId?: string,
): boolean {
  if (!unlockedIds.has(attachment.id)) return false;
  if (attachment.initialVisibleRoles.includes(roleId)) return true;
  return handoverGrants.some(
    (g) =>
      g.attachmentId === attachment.id &&
      ((g.targetRoleId && g.targetRoleId === roleId) || (g.targetUserId && userId && g.targetUserId === userId)),
  );
}
