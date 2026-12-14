import { context, type Question } from "../../../shared/contracts.js";
const base = {
  systemId: "CN_CPA" as const,
  packVersion: context.packVersion,
  difficulty: "基础演示",
  sourceLabel: "项目自编演示 · 未经 CPA 专业审核",
};
export const questions: Question[] = [
  {
    ...base,
    id: "acc-01-v1",
    subject: "accounting",
    title: "从会计等式开始",
    knowledge: "会计等式",
    stem: "【自编演示】假设某企业期末资产为 150 万元，负债为 90 万元。按“资产 = 负债 + 所有者权益”，所有者权益是多少？",
    options: ["40 万元", "60 万元", "90 万元", "240 万元"],
    correct: 1,
    explanation:
      "按题干给定等式：所有者权益 = 150 − 90 = 60 万元。先确认单位一致，再代入等式。该题仅演示训练流程，不代表正式考试难度。",
  },
  {
    ...base,
    id: "acc-02-v1",
    subject: "accounting",
    title: "理解存货毛利",
    knowledge: "基础利润计算",
    stem: "【自编演示】只考虑题干给出的销售收入 100 万元与对应销售成本 70 万元，毛利为收入减成本。毛利是多少？",
    options: ["20 万元", "30 万元", "70 万元", "170 万元"],
    correct: 1,
    explanation:
      "毛利 = 100 − 70 = 30 万元。题干没有要求净利润，不能额外推定费用与税额。",
  },
  {
    ...base,
    id: "aud-01-v1",
    subject: "audit",
    title: "证据与结论的边界",
    knowledge: "证据意识",
    stem: "【逻辑训练】某复核规则要求“只有取得原始凭证，才可确认该金额”。目前仅有口头描述且无原始凭证。按此给定规则应如何处理？",
    options: [
      "直接确认",
      "因为金额小就确认",
      "暂不确认并取得规定证据",
      "让 AI 猜测凭证内容",
    ],
    correct: 2,
    explanation:
      "按题干规则，确认金额的必要证据尚未满足，应继续取得证据。这是自编逻辑情境，不替代真实审计准则的具体判断。",
  },
  {
    ...base,
    id: "aud-02-v1",
    subject: "audit",
    title: "识别样本范围",
    knowledge: "结论范围",
    stem: "【逻辑训练】你只检查了 10 份记录中的 2 份，且这 2 份无误。仅依据这些信息，下列哪项表述最准确？",
    options: [
      "10 份全部无误",
      "已检查的 2 份未发现错误",
      "剩余 8 份全部错误",
      "可以保证没有任何风险",
    ],
    correct: 1,
    explanation:
      "已知证据只直接支持已检查的 2 份记录。对整体推断需要额外方法与条件，不能在此题中补造。",
  },
  {
    ...base,
    id: "fin-01-v1",
    subject: "finance",
    title: "盈亏平衡的第一步",
    knowledge: "本量利基础",
    stem: "【自编演示】假设售价每件 100 元、单位变动成本 60 元、固定成本 4,000 元。按“固定成本 ÷ 单位边际贡献”计算盈亏平衡销量。",
    options: ["40 件", "60 件", "100 件", "160 件"],
    correct: 2,
    explanation:
      "单位边际贡献 = 100 − 60 = 40 元；盈亏平衡销量 = 4,000 ÷ 40 = 100 件。假设及计算式均由题干提供。",
  },
  {
    ...base,
    id: "fin-02-v1",
    subject: "finance",
    title: "单期现值计算",
    knowledge: "资金时间价值",
    stem: "【自编演示】一年后收到 1,100 元，题设单期折现率为 10%，按“未来金额 ÷ (1 + 折现率)”计算现值。",
    options: ["990 元", "1,000 元", "1,100 元", "1,210 元"],
    correct: 1,
    explanation:
      "现值 = 1,100 ÷ 1.10 = 1,000 元。本题忽略其他现金流、税费和风险调整。",
  },
  {
    ...base,
    id: "str-01-v1",
    subject: "strategy",
    title: "区分内部与外部",
    knowledge: "情境分类",
    stem: "【自编分类训练】本题规定内部因素指企业自身条件，外部因素指企业外部环境。下列哪项属于内部因素？",
    options: [
      "行业需求变化",
      "竞争者推出新品",
      "企业自身员工技能",
      "行业监管变化",
    ],
    correct: 2,
    explanation:
      "企业自身员工技能符合题设内部因素定义，其余描述的是企业之外的变化。",
  },
  {
    ...base,
    id: "str-02-v1",
    subject: "strategy",
    title: "风险优先级计算",
    knowledge: "风险评估基础",
    stem: "【自编演示】某训练模型规定风险值 = 概率 × 损失。风险 A 的概率为 20%，损失 100 万元；风险 B 为 10%，损失 300 万元。哪项正确？",
    options: [
      "A 为 20、B 为 30 万元，B 较高",
      "A 为 100、B 为 300 万元",
      "两者相等",
      "没有任何计算依据",
    ],
    correct: 0,
    explanation:
      "按题设模型，A = 0.2 × 100 = 20，B = 0.1 × 300 = 30。该简化模型不是所有实际风险决策的唯一依据。",
  },
  {
    ...base,
    id: "law-01-v1",
    subject: "law",
    title: "先确认适用规则",
    knowledge: "规则时点意识",
    stem: "【逻辑训练】资料甲适用于训练版本 A，资料乙适用于训练版本 B。当前任务明确要求版本 A。应首先选择哪份资料？",
    options: [
      "任意选择",
      "资料甲并核对适用范围",
      "直接合并两份规则",
      "只看文件更新日期",
    ],
    correct: 1,
    explanation:
      "应先按任务要求匹配版本 A，再核对具体适用范围。此题不引用或解释任何具体法律条文。",
  },
  {
    ...base,
    id: "law-02-v1",
    subject: "law",
    title: "必要条件不能省略",
    knowledge: "条件分析",
    stem: "【逻辑训练】某虚构规则规定“同时满足 X 和 Y 才可办理”。已知 X 满足，Y 尚未核实，应如何表述？",
    options: [
      "已经满足全部条件",
      "Y 一定不满足",
      "尚不能确认全部条件满足",
      "不再需要核实 Y",
    ],
    correct: 2,
    explanation:
      "同时满足是合取条件；Y 未核实，不能确认全部条件成立。该规则为题设虚构，不代表真实业务规定。",
  },
  {
    ...base,
    id: "tax-01-v1",
    subject: "tax",
    title: "题设税率计算",
    knowledge: "比例计算",
    stem: "【纯计算演示】本题虚构计税金额 10,000 元与税率 5%，仅按金额乘税率计算。结果是多少？题设税率不代表任何现行税种。",
    options: ["50 元", "500 元", "1,000 元", "5,000 元"],
    correct: 1,
    explanation:
      "10,000 × 5% = 500 元。5% 只是本题假设，不能用于现实纳税或正式考试规则判断。",
  },
  {
    ...base,
    id: "tax-02-v1",
    subject: "tax",
    title: "识别缺失条件",
    knowledge: "法规与事实完整性",
    stem: "【逻辑训练】某问题需要计税依据、适用税率和纳税期间三个条件，但用户只给了金额。最合适的下一步是什么？",
    options: [
      "随便套用一个税率",
      "默认所有税种税率相同",
      "补齐缺失条件后再判断",
      "只根据金额大小确定税种",
    ],
    correct: 2,
    explanation:
      "应明确任务中的税种、适用期间及相关条件，再使用有来源的规则。缺失条件时不能编造税率。",
  },
];
export function publicQuestions() {
  return questions.map(({ correct, explanation, ...q }) => q);
}
export function getQuestion(id: string) {
  const q = questions.find((q) => q.id === id);
  if (!q) throw new Error("QUESTION_NOT_FOUND");
  return q;
}
