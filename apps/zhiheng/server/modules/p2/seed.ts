import type { ContentPack } from '../../../shared/p2-contracts.js';
import { lessons } from '../study-hub/lessons.js';

export const legacyPack: ContentPack = {
  formatVersion: 1, systemId: 'CN_CPA', id: 'CN-DEMO-2026', version: 'v1', title: '原有六科基础卡（兼容保留）', year: 2026,
  syllabus: { status: 'unverified', version: '', source: '原知识卡保留的大纲链接仅为结构参考，未核验年度覆盖。' },
  regulationAsOf: '2026-11-02', source: { author: '独砺项目', title: '原有十二张自编基础卡', locator: '内置 study-hub/lessons.ts，原标识不变', rights: 'original', rightsStatement: '项目自编演示；不含官方教材原文。' },
  review: { status: 'unreviewed', reviewer: '', scope: '未经 CPA 专业审核，不代表完整教材。' },
  coverage: [...new Set(lessons.map(l => l.subject))].map(unit => ({ unit, covered: lessons.filter(l => l.subject === unit).map(l => l.chapter), gaps: ['正式年度大纲覆盖和专业编审尚未完成'] })),
  lessons: lessons.map(l => ({ id: l.id, unit: l.subject, chapter: l.chapter, knowledgePoint: l.title, relatedIds: l.relatedIds, title: l.title, minutes: l.minutes, body: [l.summary, ...l.points, l.formula ?? '', l.pitfall].filter(Boolean).join('\n\n'), example: l.example, referenceAnswer: '本卡为阅读材料；请结合正文复盘，不作考试评分。' })),
};

const cases: [ContentPack['lessons'][number]['unit'], string, string, string, string][] = [
  ['accounting', '资金来源与会计等式', '只依据题设“资产=负债+所有者权益”推演，不把单项增减误当利润。', '甲企业原资产100万元、负债40万元。收到股东现金投入20万元且无其他业务。列出变化后的资产、负债、权益，并解释平衡关系。', '原权益=100−40=60。投入后资产120、负债40、权益80，120=40+80。股东投入是权益来源的变化；题设不支持推断收入或净利润。'],
  ['audit', '证据范围与推断', '把证据、待核实陈述与尚未验证的范围分开记录。此练习不是审计准则的替代。', '仓库清单有100个品项，只对其中10个做了记录核对，10个均一致。能否断言全部100个均无误？写出可支持的结论和后续所需信息。', '可表述为已核对的10个品项在本次核对范围内一致。其余90个尚未检查，不能据此断言全部无误；应说明样本选择、核对方法及需要进一步取得的证据。'],
  ['finance', '简化现金流比较', '按相同时间点、相同口径比较现金流。以下题目自定假设，不宣称适用正式考试规则。', '假设年末收取110元，年折现率10%，仅考虑一年、无其他收支。现值是多少？与今天支付100元比较，净现值是多少？', '现值=110÷1.10=100元；净现值=−100+100=0元。结论仅成立于题设时点、折现率和现金流假设。'],
  ['strategy', '将风险与应对对应', '先明确目标和风险，再检查拟议措施是否作用于该风险，不把风险降低说成风险消失。', '某工厂依赖单一供应商。团队拟增加第二家合格供应商。指出目标、风险、措施及仍存在的一项不确定性。', '目标可为维持供货连续性；风险为单一来源中断；措施为引入第二家合格供应商。仍须核实第二家供货能力、质量或两家共同暴露的地域风险，不能保证永不中断。'],
  ['law', '从适用条件到结论', '本例规则完全由题设虚构，不构成现行法律解释。判断法律问题应另行核验法源与适用日期。', '【虚构规则】只有双方签字且审批完成，方案才生效。双方已签字，但审批尚未完成。按题设可以认定生效吗？还缺什么？', '不能。题设要求两个条件同时满足，审批完成这一条件缺失。现实合同效力不可直接套用此虚构规则，须核实现行法律和具体事实。'],
  ['tax', '税额计算的口径', '本例税率由题设假定，不能作为任何年度法定税率使用。先区分含税与不含税口径。', '【假定规则】不含税金额200元，题设税率5%，税额=不含税金额×税率。不考虑其他事项。计算税额与含税总额。', '税额=200×5%=10元；含税总额=210元。5%只是本题假设，不代表现行税制；法规与年度适用性仍需专业核验。'],
  ['paper1', '跨科材料：库存与证据', '综合试卷一的跨科阅读与思路演练，不模拟真实卷长、分值或官方科目权重。材料仅包含会计与审计基础。', '【原创材料】企业清单记载存货80万元，盘点记录为70万元。负责人仅口头解释差额为“在途商品”，尚无其他凭据。子题一：写出差额；子题二：能否直接调整账面？子题三：列出需要进一步核实的事项。', '一：差额10万元。二：现有信息不足以直接确认差额性质或最终账务处理。三：核实盘点范围与时点、在途商品权属和凭据、收发记录及账实衔接。按每个子题自查依据与未确定项；这是参考复盘，不是正式评分。'],
  ['paper2', '跨科材料：资金与供应风险', '综合试卷二的业务分析演练，不冒充正式考试案例或评分量规。', '【原创材料】企业计划今天支付100万元，预计一年后收到110万元；题设折现率10%。目前仅有一家原料供应商。子题一：按给定现金流计算净现值；子题二：指出一项供应风险；子题三：提出措施并说明需要核实的限制。', '一：−100+110÷1.10=0万元，仅在题设假定下成立。二：单一供应商中断会影响经营。三：评估第二来源并核实供货能力、质量和成本。净现值为零不等于所有经营风险已被消除。本参考仅支持自查，不提供专业考试评分。'],
];
export const representativePack: ContentPack = {
  formatVersion: 1, systemId: 'CN_CPA', id: 'DULI-FOUNDATION-2026', version: 'v1', title: '六科与综合双卷 · 原创思路演练', year: 2026,
  syllabus: { status: 'unverified', version: '', source: '未以官方年度大纲完成覆盖核验；年度为本内容包登记年度。' }, regulationAsOf: '2026-11-06',
  source: { author: '独砺项目', title: 'P2 原创基础思路与跨科材料', locator: '内置 p2/seed.ts · 八个独立代表单元', rights: 'original', rightsStatement: '本项目原创演示文本及虚构题设；不转载教材或试题，不宣称官方授权。' },
  review: { status: 'unreviewed', reviewer: '', scope: '未经 CPA 专业审核；仅用于验证阅读、草稿、复盘和版本保存。' },
  coverage: cases.map(([unit, title]) => ({ unit, covered: [title], gaps: ['其余章节未覆盖', '年度大纲及法规适用性尚未专业核验', '非正式题库、非完整综合卷'] })),
  lessons: cases.map(([unit, title, body, example, referenceAnswer]) => ({ id: `${unit}-foundation-01`, unit, chapter: title, knowledgePoint: title, relatedIds: [], title, minutes: unit.startsWith('paper') ? 30 : 15, body, example, referenceAnswer })),
};
