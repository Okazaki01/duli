import {
  coreQuestionSchema,
  coreVersion,
  type CoreQuestion,
} from "../../../shared/learning-core";
import type { LearningUnit } from "../../../shared/p2-contracts";
const original =
  "独砺原创基础训练；按给定条件作答，非官方真题，未获CPA专业认证。教材定位仅为概念阅读入口，不声称该题出自教材。";
const rows: {
  unit: LearningUnit;
  topic: string;
  single: {
    prompt: string;
    options: string[];
    answer: number;
    reference: string;
  };
  multiple: {
    prompt: string;
    options: string[];
    answer: number[];
    reference: string;
  };
  numeric: { prompt: string; answer: number; reference: string };
  written: { prompt: string; answer: string; points: string[] };
}[] = [
  {
    unit: "accounting",
    topic: "会计要素与账务关系",
    single: {
      prompt:
        "企业收到所有者投入现金20万元，不考虑其他事项，哪一组变化符合“资产=负债+所有者权益”？",
      options: [
        "资产和负债各增加20",
        "资产和所有者权益各增加20",
        "只有利润增加20",
        "只有资产增加20",
      ],
      answer: 1,
      reference:
        "收到投入使资产与所有者权益等额增加；投入不因收到现金而成为营业收入。",
    },
    multiple: {
      prompt: "在题设的资产负债表关系中，下列哪些属于资产项目？",
      options: ["库存现金", "应收账款", "应付账款", "所有者投入形成的实收资本"],
      answer: [0, 1],
      reference:
        "现金与应收账款是资产；应付账款属于负债，实收资本属于所有者权益。",
    },
    numeric: {
      prompt:
        "期末资产为360万元、负债为210万元。按资产=负债+所有者权益，权益是多少万元？",
      answer: 150,
      reference: "360−210=150万元。先核对口径和单位，再应用等式。",
    },
    written: {
      prompt:
        "企业赊销一批商品，负责人说“尚未收款，所以绝不可能确认收入”。只评价这一推理是否充分，列出应核实的事实，不要求编制分录。",
      answer:
        "收款与收入确认不能简单等同。应结合交易事实判断是否满足收入确认条件，核实合同、履约与控制权转移、金额等；题设信息不足，不应直接确认或否定收入。",
      points: [
        "区分收款与收入确认",
        "核实合同、履约或控制权等事实",
        "对信息不足保留结论",
      ],
    },
  },
  {
    unit: "audit",
    topic: "审计证据与风险意识",
    single: {
      prompt:
        "审计人员仅获得管理层口头说明，尚未取得其他证据。对一个重要余额最稳妥的做法是？",
      options: [
        "直接接受所有说明",
        "记录需进一步核实的事项并实施适当程序",
        "让模型猜测余额",
        "用过去年度结论自动替代本年证据",
      ],
      answer: 1,
      reference:
        "应根据具体认定和风险取得充分、适当的审计证据；口头说明不能无条件替代所需程序。",
    },
    multiple: {
      prompt: "设计证据核对时，哪些做法有助于避免过度推断？",
      options: [
        "明确检查针对的认定",
        "记录样本范围和方法",
        "把抽查一致写成全体无差错",
        "说明证据尚不能支持的部分",
      ],
      answer: [0, 1, 3],
      reference:
        "认定、检查范围与证据局限应被保留；有限抽查不能无条件支持总体零差错。",
    },
    numeric: {
      prompt:
        "某清单有200项，已检查40项。这里只计算覆盖比例，不据此推断审计保证程度。覆盖比例为多少百分比？输入百分数数值。",
      answer: 20,
      reference:
        "40÷200×100%=20%。该比例不是审计保证率，也不能单独证明抽样充分性。",
    },
    written: {
      prompt:
        "存货清单100项，仅核对10项且均一致。请写出可支持的结论、不能直接支持的结论和进一步核查方向。",
      answer:
        "可以描述已核对10项在本次核对范围内一致，不能直接断言其余90项均无误；还需结合选样方法、相关认定和风险决定进一步程序。",
      points: [
        "准确限定已检查范围",
        "拒绝总体均无误的无条件推断",
        "联系认定、风险或选样设计进一步程序",
      ],
    },
  },
  {
    unit: "finance",
    topic: "货币时间价值与现金流",
    single: {
      prompt:
        "在其他条件不变、折现率为正时，同样100元现金流分别在一年后和两年后收到，哪项正确？",
      options: [
        "两年后现值更高",
        "两者现值必然相同",
        "一年后收到的现值更高",
        "不需要比较时点",
      ],
      answer: 2,
      reference: "相同正折现率下，时间越远，折现期数越多，现值越低。",
    },
    multiple: {
      prompt: "计算项目净现值前，哪些信息应保持一致或明确？",
      options: [
        "现金流发生时点",
        "现金流金额与计量口径",
        "适用折现率及其假设",
        "只看会计利润即可，不需现金流",
      ],
      answer: [0, 1, 2],
      reference:
        "净现值取决于相关现金流与时点以及折现率；会计利润不能无条件替代现金流。",
    },
    numeric: {
      prompt:
        "今天支出100万元，一年后收回110万元，折现率10%，无其他现金流。净现值是多少万元？",
      answer: 0,
      reference: "NPV=−100+110÷1.1=0万元。此结论取决于题设现金流与折现率。",
    },
    written: {
      prompt:
        "某项目按预测现金流计算净现值为正。能否由此保证项目不会亏损？说明评价还应关注的两类假设。",
      answer:
        "不能。净现值为正是给定假设下的结果，仍需检验收入/成本与现金流预测、折现率、执行及情景风险，并可进行敏感性分析。",
      points: [
        "说明正净现值不构成结果保证",
        "检验现金流预测假设",
        "检验折现率或风险情景",
      ],
    },
  },
  {
    unit: "strategy",
    topic: "目标、风险与应对",
    single: {
      prompt:
        "企业完全依赖一家供应商，准备评估第二来源。该措施直接针对哪类问题？",
      options: [
        "保证永远无风险",
        "单一来源供应中断风险",
        "已经发生的所有财务报表差错",
        "所有战略问题",
      ],
      answer: 1,
      reference:
        "第二来源可降低单一供应商依赖，但仍需评估其质量、能力、成本及共同风险。",
    },
    multiple: {
      prompt: "评估第二供应来源时，哪些事项值得核实？",
      options: [
        "产能与交付能力",
        "质量与合规条件",
        "与现有来源共同暴露的风险",
        "只要名字不同就视为完全独立",
      ],
      answer: [0, 1, 2],
      reference: "不同名称不保证风险独立，应评估真实能力及共同暴露。",
    },
    numeric: {
      prompt:
        "原计划每日需要100件原料，现有库存500件，假定每天消耗固定且没有补货。库存可维持多少天？",
      answer: 5,
      reference: "500÷100=5天。该简化值未计需求波动或安全库存要求。",
    },
    written: {
      prompt:
        "为降低断供风险，团队建议双来源采购。请按“目标—风险—措施—残余风险”列出一个完整分析。",
      answer:
        "目标是持续经营和及时交付；风险为单一来源中断；措施是建立经过质量与产能验证的第二来源；残余风险包括共同地域风险、成本和切换能力不足等。",
      points: [
        "明确目标与具体风险",
        "措施和风险有对应关系",
        "指出并核验残余风险",
      ],
    },
  },
  {
    unit: "law",
    topic: "法源、条件与事实识别",
    single: {
      prompt:
        "【题设规则，不是现行法条】只有双方签字且指定审批完成，方案才生效。现已签字、未审批。按此规则应如何判断？",
      options: [
        "必然已经生效",
        "尚缺一项生效条件",
        "签字等于审批",
        "可以不核对规则直接判断",
      ],
      answer: 1,
      reference:
        "题设要求两个条件同时满足；审批未完成。不能把该虚构规则套用于现实合同效力。",
    },
    multiple: {
      prompt: "面对一个现实合同效力问题，哪些信息通常应先核实？",
      options: [
        "适用法源与有效版本",
        "当事人及交易事实",
        "相关时间与适用条件",
        "只凭文件标题即可定案",
      ],
      answer: [0, 1, 2],
      reference:
        "法源、版本、事实和适用条件应对应。标题本身不能替代具体法律分析。",
    },
    numeric: {
      prompt:
        "【题设约定】借款本金10000元，简单年利率5%，期限1年；不讨论法定上限或其他费用。按约定计算利息多少元？",
      answer: 500,
      reference:
        "按题设简单计息：10000×5%×1=500元；本题不构成对现实借款合法性或利率上限的判断。",
    },
    written: {
      prompt:
        "资料中两份规则分别标注不同修订时间，结论似有冲突。请说明在作出法律判断前的核验步骤。",
      answer:
        "确认规则层级、发布机关、生效/废止及过渡条款，对照事项发生时间与适用范围；查证权威现行文本，不能简单以较新文件标题取代所有旧规则。",
      points: [
        "确认法源、层级及权威文本",
        "核实生效废止与过渡时间",
        "对照案件事实和适用范围",
      ],
    },
  },
  {
    unit: "tax",
    topic: "计税依据与适用期间",
    single: {
      prompt:
        "【本题自定计算规则】应纳税额=不含税金额×题设税率。题干给出不含税金额时，最先应核对什么？",
      options: [
        "金额口径、适用期间和题设税率",
        "直接把含税收入代入",
        "把任何历史税率当成永久有效",
        "不必关注是否有减免或特殊规定",
      ],
      answer: 0,
      reference:
        "先核对口径与适用条件。正式税务处理还需核实有效法规、税目、优惠和期间，本题只按给定规则训练。",
    },
    multiple: {
      prompt: "整理一项税务资料的来源时，应保留哪些信息？",
      options: [
        "法规发布与生效信息",
        "相关交易或纳税期间",
        "出处及适用条件",
        "只保留最终税额而删除依据",
      ],
      answer: [0, 1, 2],
      reference:
        "保留规则及交易期间和来源，才能复核税额；年度目标与法规适用期间须分别记录。",
    },
    numeric: {
      prompt:
        "【假设税率，仅按题设】不含税金额1000元，税率5%，没有其他抵扣或减免，税额为多少元？",
      answer: 50,
      reference: "1000×5%=50元；5%为本题假设，不能视为当前任何税目的法定税率。",
    },
    written: {
      prompt:
        "2027年备考用户找到2026年税法教材。请说明如何使用，并列出必须另行核验的事项。",
      answer:
        "可明确作为2026版本的历史或基础参考使用；不能静默改成2027适用。应核验2027已公布大纲、法规生效与适用截止、税率/优惠等变化，保留教材版本与原页引用。",
      points: [
        "明确区分目标年度与资料年度",
        "核验后续大纲法规变化和适用期间",
        "保留来源版本及原页定位",
      ],
    },
  },
];
const bank: CoreQuestion[] = [];
for (const r of rows) {
  const base = {
    version: coreVersion,
    year: 2026,
    systemId: "CN_CPA" as const,
    unit: r.unit,
    chapterId: `${r.unit}-ch-01`,
    material:
      "零基础原创练习。先独立作答，再核对解析；主观题按量规自评，结果仅供复盘。",
    sourceLabel: original,
    reviewStatus: "original-reference" as const,
    references: [
      {
        bookId: r.unit,
        chapterId: `${r.unit}-ch-01`,
        page: 1,
        note: "教材本章定位由导入目录提供；本题为独砺原创，不是教材摘录。",
      },
    ],
  };
  for (const kind of ["single", "multiple", "numeric", "written"] as const) {
    const v = r[kind];
    const p: any = {
      id: "p1",
      kind,
      prompt: v.prompt,
      answer: v.answer,
      maxScore: kind === "written" ? 6 : 2,
      reference: "reference" in v ? v.reference : v.answer,
      rubric: [],
    };
    if ("options" in v) p.options = v.options;
    if (kind === "numeric") p.tolerance = 0.001;
    if (kind === "written")
      p.rubric = r.written.points.map((point, i) => ({
        id: `r${i + 1}`,
        point,
        maxScore: 2,
      }));
    bank.push({
      ...base,
      id: `${r.unit}-${kind}-01`,
      title: `${r.topic} · ${{ single: "单选", multiple: "多选", numeric: "计算", written: "分析" }[kind]}`,
      parts: [p],
    });
  }
}
const comprehensive: CoreQuestion[] = [
  {
    id: "paper1-case-01",
    version: coreVersion,
    year: 2026,
    systemId: "CN_CPA",
    unit: "paper1",
    title: "综合试卷一 · 存货、证据与计税资料",
    chapterId: "paper1-case",
    material:
      "【原创案例】某企业期末存货账面金额80万元，盘点对应金额70万元。管理层口头解释差额为在途商品，尚无权属及运输凭证。另有一笔假设交易，不含税金额1000元，题设税率5%，不考虑其他抵扣。请分清计算、会计判断、审计证据与税额依据。",
    sourceLabel: original,
    reviewStatus: "original-reference",
    references: ["accounting", "audit", "tax"].map((bookId) => ({
      bookId,
      chapterId: `${bookId}-ch-01`,
      page: 1,
      note: "跨科基础阅读入口，非官方综合真题。",
    })),
    parts: [
      {
        id: "difference",
        kind: "numeric",
        prompt: "账面与盘点金额差额为多少万元？",
        answer: 10,
        tolerance: 0.001,
        reference: "80−70=10万元。差额的算术值不能单独确定账务处理。",
        maxScore: 10,
        rubric: [],
      },
      {
        id: "evidence",
        kind: "written",
        prompt:
          "是否可以仅凭口头说明确认差额性质并直接调整账面？列出需要核实的事项。",
        answer:
          "信息不足。应核对盘点范围/时点、在途商品权属及运输和收发凭证，并结合具体会计确认条件与相关认定决定进一步程序；不能仅凭口头说明直接定性。",
        reference: "将差额计算与会计判断、审计证据分开，说明尚未取得的事实。",
        maxScore: 30,
        rubric: [
          { id: "r1", point: "对口头说明和信息不足保持审慎", maxScore: 10 },
          { id: "r2", point: "核对范围时点、权属与凭证", maxScore: 10 },
          {
            id: "r3",
            point: "将会计处理与证据程序联系且不直接无据调整",
            maxScore: 10,
          },
        ],
      },
      {
        id: "tax",
        kind: "numeric",
        prompt: "只按给定假设计算税额，单位元。",
        answer: 50,
        tolerance: 0.001,
        reference: "1000×5%=50元。此税率仅为题设，不代表现行法定税率。",
        maxScore: 10,
        rubric: [],
      },
    ],
  },
  {
    id: "paper2-case-01",
    version: coreVersion,
    year: 2026,
    systemId: "CN_CPA",
    unit: "paper2",
    title: "综合试卷二 · 投资、供应与合同条件",
    chapterId: "paper2-case",
    material:
      "【原创案例】企业今天投入100万元，预测一年后取得110万元现金流，折现率10%。原料仅由一家供应商供应。拟签第二来源协议，题设约定须双方签字并完成指定审批才生效；目前仅完成签字。请分析财管、战略风险和题设合同条件，勿把预测或虚构条款当成现实结果。",
    sourceLabel: original,
    reviewStatus: "original-reference",
    references: ["finance", "strategy", "law"].map((bookId) => ({
      bookId,
      chapterId: `${bookId}-ch-01`,
      page: 1,
      note: "跨科基础阅读入口，非官方综合真题。",
    })),
    parts: [
      {
        id: "npv",
        kind: "numeric",
        prompt: "按给定预测计算净现值，单位万元。",
        answer: 0,
        tolerance: 0.001,
        reference: "−100+110÷1.1=0万元；结果依赖预测及折现率。",
        maxScore: 10,
        rubric: [],
      },
      {
        id: "risk",
        kind: "written",
        prompt: "分析单一来源风险及第二来源措施的局限。",
        answer:
          "单一来源中断会影响交付；第二来源应核实产能、质量、成本与切换能力，并评估共同地域或上游暴露。措施降低风险，不保证风险消失。",
        reference: "按目标、风险、应对及残余风险逐项复盘。",
        maxScore: 20,
        rubric: [
          { id: "r1", point: "指出供货中断对经营目标的影响", maxScore: 10 },
          { id: "r2", point: "验证第二来源能力并指出残余风险", maxScore: 10 },
        ],
      },
      {
        id: "contract",
        kind: "written",
        prompt:
          "仅按题设约定，协议是否已经满足全部生效条件？现实法律判断还需核实什么？",
        answer:
          "未满足指定审批完成的条件。现实判断还应核验有效法律、具体交易和条款效力、适用时间等，不直接套用虚构规则。",
        reference: "区分题设逻辑结论与现实法律适用。",
        maxScore: 20,
        rubric: [
          { id: "r1", point: "指出审批条件缺失", maxScore: 10 },
          { id: "r2", point: "说明现实法源、事实与时间仍需核验", maxScore: 10 },
        ],
      },
    ],
  },
];
export const coreQuestions = [...bank, ...comprehensive].map((q) =>
  coreQuestionSchema.parse(q),
);
