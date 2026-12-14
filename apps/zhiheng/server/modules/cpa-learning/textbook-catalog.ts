// Teaching goals are original; TOC metadata is separately checked against the user-supplied copies.
export default {
  "version": "CN-CPA-TEXTBOOKS-2026-v1",
  "year": 2026,
  "books": [
    {
      "id": "accounting",
      "subject": "accounting",
      "title": "会计",
      "filename": "2026年注会-会计教材.pdf",
      "sha256": "0d1cae8e31f9fc1f90e30801e41e8f6e39cf19db68ea5d9a8a098f51e196b3f4",
      "pages": 883,
      "isbn": "978-7-5223-4647-2",
      "edition": "2026-03 第一版",
      "publisher": "中国财政经济出版社",
      "sourceStatus": "user-provided-publisher-page-checked",
      "textQuality": "ocr-unverified",
      "chapters": [
        {
          "id": "accounting-ch-01",
          "number": 1,
          "title": "总论",
          "printedStart": 1,
          "startPage": 11,
          "endPage": 43,
          "goals": [
            "识别六大会计要素与财务报告目标；用会计等式说明交易的基本影响。"
          ],
          "prerequisites": [],
          "keyTerms": [
            "会计要素",
            "财务报告",
            "会计基础"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 165,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-02",
          "number": 2,
          "title": "存货",
          "printedStart": 34,
          "startPage": 44,
          "endPage": 56,
          "goals": [
            "区分取得、发出与期末计量；沿一笔业务核对成本与可变现净值。"
          ],
          "prerequisites": [
            "总论"
          ],
          "keyTerms": [
            "存货",
            "初始计量",
            "期末计量"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 65,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-03",
          "number": 3,
          "title": "固定资产",
          "printedStart": 47,
          "startPage": 57,
          "endPage": 75,
          "goals": [
            "区分初始成本、后续支出、折旧和处置，说明各环节对账面的影响。"
          ],
          "prerequisites": [
            "总论"
          ],
          "keyTerms": [
            "固定资产",
            "折旧",
            "处置"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 95,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-04",
          "number": 4,
          "title": "无形资产",
          "printedStart": 66,
          "startPage": 76,
          "endPage": 98,
          "goals": [
            "辨别无形资产及研究开发支出，梳理取得、摊销和处置。"
          ],
          "prerequisites": [
            "总论"
          ],
          "keyTerms": [
            "无形资产",
            "研发支出",
            "摊销"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 115,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-05",
          "number": 5,
          "title": "投资性房地产",
          "printedStart": 89,
          "startPage": 99,
          "endPage": 111,
          "goals": [
            "识别投资性房地产并比较计量模式，解释转换和处置的关键判断。"
          ],
          "prerequisites": [
            "固定资产"
          ],
          "keyTerms": [
            "投资性房地产",
            "成本模式",
            "公允价值模式"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 65,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "accounting-ch-06",
          "number": 6,
          "title": "长期股权投资与合营安排",
          "printedStart": 102,
          "startPage": 112,
          "endPage": 154,
          "goals": [
            "先辨别投资关系，再比较成本法与权益法，梳理转换和处置。"
          ],
          "prerequisites": [
            "总论",
            "财务报告"
          ],
          "keyTerms": [
            "长期股权投资",
            "成本法",
            "权益法",
            "合营安排"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 215,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "accounting-ch-07",
          "number": 7,
          "title": "资产减值",
          "printedStart": 144,
          "startPage": 155,
          "endPage": 174,
          "goals": [
            "比较账面价值与可收回金额，识别资产组和商誉减值的判断。"
          ],
          "prerequisites": [
            "固定资产",
            "无形资产"
          ],
          "keyTerms": [
            "可收回金额",
            "资产组",
            "商誉减值"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 100,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-08",
          "number": 8,
          "title": "负债",
          "printedStart": 164,
          "startPage": 175,
          "endPage": 188,
          "goals": [
            "按期限区分负债并跟踪取得、计息及偿还对账面的影响。"
          ],
          "prerequisites": [
            "总论"
          ],
          "keyTerms": [
            "流动负债",
            "非流动负债",
            "应付债券"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 70,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "accounting-ch-09",
          "number": 9,
          "title": "职工薪酬",
          "printedStart": 178,
          "startPage": 189,
          "endPage": 202,
          "goals": [
            "区分各类薪酬，依据服务期间和受益对象理解确认与分配。"
          ],
          "prerequisites": [
            "负债"
          ],
          "keyTerms": [
            "短期薪酬",
            "离职后福利",
            "辞退福利"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 70,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-10",
          "number": 10,
          "title": "股份支付",
          "printedStart": 192,
          "startPage": 203,
          "endPage": 222,
          "goals": [
            "区分结算方式和服务期，识别等待期估计及后续处理。"
          ],
          "prerequisites": [
            "所有者权益",
            "职工薪酬"
          ],
          "keyTerms": [
            "权益结算",
            "现金结算",
            "授予日"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 100,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "accounting-ch-11",
          "number": 11,
          "title": "借款费用",
          "printedStart": 212,
          "startPage": 223,
          "endPage": 232,
          "goals": [
            "判断资本化起止和暂停条件，并区分借款费用计入成本或损益。"
          ],
          "prerequisites": [
            "固定资产",
            "负债"
          ],
          "keyTerms": [
            "资本化",
            "费用化",
            "专门借款"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 50,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-12",
          "number": 12,
          "title": "或有事项",
          "printedStart": 222,
          "startPage": 233,
          "endPage": 245,
          "goals": [
            "区分现时义务与不确定事项，比较确认、计量和披露。"
          ],
          "prerequisites": [
            "负债"
          ],
          "keyTerms": [
            "预计负债",
            "或有负债",
            "或有资产"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 65,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "accounting-ch-13",
          "number": 13,
          "title": "金融工具与保险合同",
          "printedStart": 235,
          "startPage": 246,
          "endPage": 334,
          "goals": [
            "先区分金融资产和负债，再理解分类、计量、转移及披露的联系。"
          ],
          "prerequisites": [
            "负债",
            "财务报告"
          ],
          "keyTerms": [
            "金融资产",
            "金融负债",
            "重分类",
            "减值"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 445,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-14",
          "number": 14,
          "title": "租赁",
          "printedStart": 324,
          "startPage": 335,
          "endPage": 365,
          "goals": [
            "从合同识别租赁，比较承租人与出租人的主要处理。"
          ],
          "prerequisites": [
            "负债",
            "固定资产"
          ],
          "keyTerms": [
            "使用权资产",
            "租赁负债",
            "承租人",
            "出租人"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 155,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-15",
          "number": 15,
          "title": "持有待售的非流动资产、处置组和终止经营",
          "printedStart": 355,
          "startPage": 366,
          "endPage": 385,
          "goals": [
            "识别分类条件，区分计量、列报和终止经营披露。"
          ],
          "prerequisites": [
            "固定资产",
            "财务报告"
          ],
          "keyTerms": [
            "持有待售",
            "处置组",
            "终止经营"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 100,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-16",
          "number": 16,
          "title": "所有者权益",
          "printedStart": 375,
          "startPage": 386,
          "endPage": 398,
          "goals": [
            "区分所有者投入、其他权益工具和留存收益的来源。"
          ],
          "prerequisites": [
            "总论"
          ],
          "keyTerms": [
            "实收资本",
            "资本公积",
            "留存收益"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 65,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "accounting-ch-17",
          "number": 17,
          "title": "收入、费用和利润",
          "printedStart": 388,
          "startPage": 399,
          "endPage": 455,
          "goals": [
            "跟踪合同中履约义务和收入确认，并区分收入、费用与利润。"
          ],
          "prerequisites": [
            "总论",
            "存货"
          ],
          "keyTerms": [
            "收入确认",
            "履约义务",
            "费用",
            "利润"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 285,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-18",
          "number": 18,
          "title": "政府补助",
          "printedStart": 445,
          "startPage": 456,
          "endPage": 469,
          "goals": [
            "识别补助类型和确认条件，比较与资产或收益相关的处理。"
          ],
          "prerequisites": [
            "收入",
            "费用和利润"
          ],
          "keyTerms": [
            "政府补助",
            "资产相关",
            "收益相关"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 70,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "accounting-ch-19",
          "number": 19,
          "title": "所得税",
          "printedStart": 459,
          "startPage": 470,
          "endPage": 496,
          "goals": [
            "对照账面价值与计税基础，理解暂时性差异与递延所得税。"
          ],
          "prerequisites": [
            "资产与负债",
            "利润"
          ],
          "keyTerms": [
            "计税基础",
            "暂时性差异",
            "递延所得税"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 135,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-20",
          "number": 20,
          "title": "非货币性资产交换",
          "printedStart": 486,
          "startPage": 497,
          "endPage": 511,
          "goals": [
            "判断交换特征、商业实质与计量基础，再跟踪换入换出资产。"
          ],
          "prerequisites": [
            "固定资产",
            "公允价值"
          ],
          "keyTerms": [
            "非货币性资产",
            "商业实质",
            "公允价值"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 75,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-21",
          "number": 21,
          "title": "债务重组",
          "printedStart": 501,
          "startPage": 512,
          "endPage": 525,
          "goals": [
            "分别从债权人和债务人的角度辨认重组资产与债务的处理。"
          ],
          "prerequisites": [
            "负债",
            "金融工具"
          ],
          "keyTerms": [
            "债务重组",
            "债权人",
            "债务人"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 70,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-22",
          "number": 22,
          "title": "外币折算",
          "printedStart": 515,
          "startPage": 526,
          "endPage": 536,
          "goals": [
            "区分交易发生、期末折算和外币报表折算三个环节。"
          ],
          "prerequisites": [
            "财务报告"
          ],
          "keyTerms": [
            "记账本位币",
            "外币交易",
            "报表折算"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 55,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "accounting-ch-23",
          "number": 23,
          "title": "财务报告",
          "printedStart": 526,
          "startPage": 537,
          "endPage": 580,
          "goals": [
            "辨认报表主要组成，并说明资产、负债和利润之间的联系。"
          ],
          "prerequisites": [
            "总论",
            "收入和负债"
          ],
          "keyTerms": [
            "资产负债表",
            "利润表",
            "现金流量表",
            "附注"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 220,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-24",
          "number": 24,
          "title": "会计政策、会计估计及其变更和差错更正",
          "printedStart": 570,
          "startPage": 581,
          "endPage": 600,
          "goals": [
            "区分政策变更、估计变更及差错，理解追溯与未来适用的差别。"
          ],
          "prerequisites": [
            "财务报告"
          ],
          "keyTerms": [
            "会计政策",
            "会计估计",
            "前期差错"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 100,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-25",
          "number": 25,
          "title": "资产负债表日后事项",
          "printedStart": 590,
          "startPage": 601,
          "endPage": 611,
          "goals": [
            "依据事项与报告日条件区分调整和披露。"
          ],
          "prerequisites": [
            "财务报告"
          ],
          "keyTerms": [
            "调整事项",
            "非调整事项",
            "报告日"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 55,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-26",
          "number": 26,
          "title": "企业合并",
          "printedStart": 601,
          "startPage": 612,
          "endPage": 647,
          "goals": [
            "先判断控制与合并类型，再梳理合并日的计量思路。"
          ],
          "prerequisites": [
            "长期股权投资",
            "财务报告"
          ],
          "keyTerms": [
            "企业合并",
            "同一控制",
            "非同一控制"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 180,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-27",
          "number": 27,
          "title": "合并财务报表",
          "printedStart": 637,
          "startPage": 648,
          "endPage": 780,
          "goals": [
            "确定合并范围并通过小案例理解内部交易抵销及少数股东权益。"
          ],
          "prerequisites": [
            "企业合并",
            "长期股权投资",
            "财务报告"
          ],
          "keyTerms": [
            "合并范围",
            "内部交易",
            "抵销",
            "少数股东权益"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 600,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-28",
          "number": 28,
          "title": "每股收益",
          "printedStart": 769,
          "startPage": 781,
          "endPage": 794,
          "goals": [
            "区分基本与稀释口径，核对利润和股数的期间对应。"
          ],
          "prerequisites": [
            "所有者权益",
            "财务报告"
          ],
          "keyTerms": [
            "基本每股收益",
            "稀释每股收益"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 70,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-29",
          "number": 29,
          "title": "公允价值计量",
          "printedStart": 783,
          "startPage": 795,
          "endPage": 817,
          "goals": [
            "识别计量对象、市场和估值输入，解释公允价值层次。"
          ],
          "prerequisites": [
            "资产与负债的计量"
          ],
          "keyTerms": [
            "公允价值",
            "估值技术",
            "层次"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 115,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "accounting-ch-30",
          "number": 30,
          "title": "政府及民间非营利组织会计",
          "printedStart": 806,
          "startPage": 818,
          "endPage": 881,
          "goals": [
            "区分政府单位和民间非营利组织的核算对象与报表。"
          ],
          "prerequisites": [
            "总论",
            "财务报告"
          ],
          "keyTerms": [
            "政府会计",
            "预算会计",
            "非营利组织"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 320,
          "verification": "toc-checked-page-estimated"
        }
      ]
    },
    {
      "id": "audit",
      "subject": "audit",
      "title": "审计",
      "filename": "2026年注会-审计教材.pdf",
      "sha256": "753b1f67baefc00d819757cf3fa414d54d05d5836181cf1af8f3cb83571bf989",
      "pages": 707,
      "isbn": "978-7-5223-4648-9",
      "edition": "2026-03 第一版",
      "publisher": "中国财政经济出版社",
      "sourceStatus": "user-provided-publisher-page-checked",
      "textQuality": "ocr-unverified",
      "chapters": [
        {
          "id": "audit-ch-01",
          "number": 1,
          "title": "审计概述",
          "printedStart": 3,
          "startPage": 13,
          "endPage": 37,
          "goals": [
            "了解审计为何存在，区分管理层认定、审计目标与审计风险。"
          ],
          "prerequisites": [
            "会计基本报表"
          ],
          "keyTerms": [
            "审计目标",
            "认定",
            "审计风险"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 125,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-02",
          "number": 2,
          "title": "职业道德基本原则和解决职业道德问题的基本思路",
          "printedStart": 28,
          "startPage": 38,
          "endPage": 59,
          "goals": [
            "识别职业道德基本原则，并练习从威胁到应对的分析。"
          ],
          "prerequisites": [
            "审计概述"
          ],
          "keyTerms": [
            "职业道德",
            "威胁",
            "防范措施"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 110,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-03",
          "number": 3,
          "title": "审计业务的独立性要求",
          "printedStart": 50,
          "startPage": 60,
          "endPage": 99,
          "goals": [
            "辨别独立性受到威胁的情形，理解防范与禁止的边界。"
          ],
          "prerequisites": [
            "职业道德基本原则"
          ],
          "keyTerms": [
            "独立性",
            "经济利益",
            "业务关系"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 200,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-04",
          "number": 4,
          "title": "审计证据",
          "printedStart": 90,
          "startPage": 100,
          "endPage": 123,
          "goals": [
            "区分证据充分性与适当性，说明函证和分析程序的用途。"
          ],
          "prerequisites": [
            "审计目标",
            "认定"
          ],
          "keyTerms": [
            "审计证据",
            "函证",
            "分析程序"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 120,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-05",
          "number": 5,
          "title": "审计抽样方法",
          "printedStart": 114,
          "startPage": 124,
          "endPage": 161,
          "goals": [
            "区分总体、样本与抽样风险，比较两类测试的抽样用途。"
          ],
          "prerequisites": [
            "审计证据"
          ],
          "keyTerms": [
            "抽样风险",
            "样本",
            "控制测试",
            "细节测试"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 190,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-06",
          "number": 6,
          "title": "审计计划",
          "printedStart": 151,
          "startPage": 162,
          "endPage": 182,
          "goals": [
            "说明审计计划与重要性的作用及其动态调整。"
          ],
          "prerequisites": [
            "审计概述",
            "审计证据"
          ],
          "keyTerms": [
            "总体策略",
            "具体计划",
            "重要性"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 105,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-07",
          "number": 7,
          "title": "风险评估",
          "printedStart": 172,
          "startPage": 183,
          "endPage": 235,
          "goals": [
            "把了解被审计单位与识别、评估重大错报风险连接起来。"
          ],
          "prerequisites": [
            "审计计划",
            "会计基础"
          ],
          "keyTerms": [
            "重大错报风险",
            "内部控制",
            "认定"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 265,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-08",
          "number": 8,
          "title": "风险应对",
          "printedStart": 225,
          "startPage": 236,
          "endPage": 256,
          "goals": [
            "根据已评估风险区分总体应对与进一步审计程序。"
          ],
          "prerequisites": [
            "风险评估",
            "审计证据"
          ],
          "keyTerms": [
            "总体应对",
            "控制测试",
            "实质性程序"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 105,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-09",
          "number": 9,
          "title": "信息技术对审计的影响",
          "printedStart": 246,
          "startPage": 257,
          "endPage": 283,
          "goals": [
            "认识信息系统如何影响财务报告，并区分一般控制与应用控制。"
          ],
          "prerequisites": [
            "风险评估"
          ],
          "keyTerms": [
            "信息技术一般控制",
            "应用控制",
            "数据分析"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 135,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-10",
          "number": 10,
          "title": "销售与收款循环的审计",
          "printedStart": 273,
          "startPage": 284,
          "endPage": 318,
          "goals": [
            "把销售业务流程与收入、应收账款相关认定和程序对应。"
          ],
          "prerequisites": [
            "收入",
            "审计证据",
            "风险应对"
          ],
          "keyTerms": [
            "收入",
            "应收账款",
            "认定",
            "控制"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 175,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-11",
          "number": 11,
          "title": "采购与付款循环的审计",
          "printedStart": 308,
          "startPage": 319,
          "endPage": 331,
          "goals": [
            "跟踪采购付款流程，分析应付账款认定和相关程序。"
          ],
          "prerequisites": [
            "负债",
            "审计证据",
            "风险应对"
          ],
          "keyTerms": [
            "采购",
            "应付账款",
            "完整性"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 65,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-12",
          "number": 12,
          "title": "生产与存货循环的审计",
          "printedStart": 321,
          "startPage": 332,
          "endPage": 353,
          "goals": [
            "把生产流程、存货认定与存货监盘等程序对应起来。"
          ],
          "prerequisites": [
            "存货",
            "审计证据"
          ],
          "keyTerms": [
            "存货",
            "成本",
            "监盘"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 110,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-13",
          "number": 13,
          "title": "货币资金的审计",
          "printedStart": 343,
          "startPage": 354,
          "endPage": 377,
          "goals": [
            "区分货币资金风险及相应核对、函证等程序。"
          ],
          "prerequisites": [
            "审计证据",
            "财务报告"
          ],
          "keyTerms": [
            "库存现金",
            "银行存款",
            "函证"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 120,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-14",
          "number": 14,
          "title": "对舞弊和法律法规的考虑",
          "printedStart": 367,
          "startPage": 378,
          "endPage": 409,
          "goals": [
            "区分舞弊与错误，理解识别风险、沟通和应对的范围。"
          ],
          "prerequisites": [
            "风险评估",
            "职业道德"
          ],
          "keyTerms": [
            "舞弊风险",
            "法律法规",
            "职业怀疑"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 160,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-15",
          "number": 15,
          "title": "审计沟通",
          "printedStart": 399,
          "startPage": 410,
          "endPage": 429,
          "goals": [
            "明确沟通对象、事项与时机，并结合责任边界表达。"
          ],
          "prerequisites": [
            "审计计划",
            "风险评估"
          ],
          "keyTerms": [
            "治理层",
            "前任注册会计师",
            "沟通"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 100,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-16",
          "number": 16,
          "title": "注册会计师利用他人的工作",
          "printedStart": 417,
          "startPage": 430,
          "endPage": 441,
          "goals": [
            "区分利用内部审计与专家工作的情形，理解审计责任边界。"
          ],
          "prerequisites": [
            "审计证据"
          ],
          "keyTerms": [
            "内部审计",
            "专家",
            "工作评价"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 60,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-17",
          "number": 17,
          "title": "对集团财务报表审计的特殊考虑",
          "printedStart": 429,
          "startPage": 442,
          "endPage": 459,
          "goals": [
            "认识集团与组成部分审计，理解沟通、风险和证据汇总。"
          ],
          "prerequisites": [
            "合并财务报表",
            "风险应对"
          ],
          "keyTerms": [
            "集团",
            "组成部分",
            "重要性"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 90,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-18",
          "number": 18,
          "title": "其他特殊项目的审计",
          "printedStart": 447,
          "startPage": 460,
          "endPage": 497,
          "goals": [
            "识别会计估计和关联方等特殊项目中的证据与判断。"
          ],
          "prerequisites": [
            "审计证据",
            "财务报告"
          ],
          "keyTerms": [
            "会计估计",
            "关联方",
            "持续经营",
            "期初余额"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 190,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-19",
          "number": 19,
          "title": "完成审计工作",
          "printedStart": 485,
          "startPage": 498,
          "endPage": 514,
          "goals": [
            "在报告前检查期后事项和书面声明，理解与证据评价的关系。"
          ],
          "prerequisites": [
            "审计证据",
            "资产负债表日后事项"
          ],
          "keyTerms": [
            "期后事项",
            "书面声明"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 85,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-20",
          "number": 20,
          "title": "审计报告",
          "printedStart": 502,
          "startPage": 515,
          "endPage": 571,
          "goals": [
            "辨认报告结构并比较不同意见类型及沟通事项。"
          ],
          "prerequisites": [
            "完成审计工作",
            "审计证据"
          ],
          "keyTerms": [
            "审计意见",
            "关键审计事项",
            "报告要素"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 285,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-21",
          "number": 21,
          "title": "审计工作底稿",
          "printedStart": 559,
          "startPage": 572,
          "endPage": 585,
          "goals": [
            "说明工作底稿记录的目的、主要要素与归档要求。"
          ],
          "prerequisites": [
            "审计过程"
          ],
          "keyTerms": [
            "工作底稿",
            "记录",
            "归档"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 70,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-22",
          "number": 22,
          "title": "企业内部控制审计",
          "printedStart": 573,
          "startPage": 586,
          "endPage": 646,
          "goals": [
            "理解自上而下的方法、控制测试与缺陷评价。"
          ],
          "prerequisites": [
            "内部控制",
            "风险评估"
          ],
          "keyTerms": [
            "内部控制",
            "缺陷",
            "控制测试"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 305,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-23",
          "number": 23,
          "title": "企业可持续信息鉴证",
          "printedStart": 633,
          "startPage": 647,
          "endPage": 680,
          "goals": [
            "认识可持续信息鉴证的业务环节与证据需求。"
          ],
          "prerequisites": [
            "审计证据",
            "鉴证业务"
          ],
          "keyTerms": [
            "可持续信息",
            "鉴证",
            "风险"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 170,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "audit-ch-24",
          "number": 24,
          "title": "会计师事务所业务质量管理",
          "printedStart": 667,
          "startPage": 681,
          "endPage": 707,
          "goals": [
            "理解事务所质量管理、项目质量复核与持续监控的关系。"
          ],
          "prerequisites": [
            "职业道德",
            "审计流程"
          ],
          "keyTerms": [
            "质量管理体系",
            "项目复核",
            "监控整改"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 135,
          "verification": "toc-and-page-checked"
        }
      ]
    },
    {
      "id": "tax",
      "subject": "tax",
      "title": "税法",
      "filename": "2026年注会-税法教材.pdf",
      "sha256": "94053aa997e464feed8038821b50352573e4fa3f613a9a73c290927e3172075c",
      "pages": 705,
      "isbn": "978-7-5223-4649-6",
      "edition": "2026-03 第一版",
      "publisher": "中国财政经济出版社",
      "sourceStatus": "user-provided-publisher-page-checked",
      "textQuality": "ocr-unverified",
      "chapters": [
        {
          "id": "tax-ch-01",
          "number": 1,
          "title": "税法总论",
          "printedStart": 1,
          "startPage": 9,
          "endPage": 42,
          "goals": [
            "从纳税人、征税对象与税率等要素认识一项税种。"
          ],
          "prerequisites": [],
          "keyTerms": [
            "税法要素",
            "税收原则",
            "征纳权利义务"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 170,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "tax-ch-02",
          "number": 2,
          "title": "增值税法",
          "printedStart": 35,
          "startPage": 43,
          "endPage": 152,
          "goals": [
            "区分征税范围与计税方法，按题设整理销项和进项。"
          ],
          "prerequisites": [
            "税法总论",
            "会计基础"
          ],
          "keyTerms": [
            "征税范围",
            "销项税额",
            "进项税额",
            "计税方法"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 550,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "tax-ch-03",
          "number": 3,
          "title": "消费税法",
          "printedStart": 144,
          "startPage": 153,
          "endPage": 178,
          "goals": [
            "识别税目及计税依据，区分题设不同计税方法。"
          ],
          "prerequisites": [
            "税法总论",
            "增值税法"
          ],
          "keyTerms": [
            "应税消费品",
            "计税依据",
            "应纳税额"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 130,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "tax-ch-04",
          "number": 4,
          "title": "企业所得税法",
          "printedStart": 170,
          "startPage": 179,
          "endPage": 265,
          "goals": [
            "从收入、扣除和调整出发梳理应纳税所得额。"
          ],
          "prerequisites": [
            "税法总论",
            "会计利润"
          ],
          "keyTerms": [
            "应纳税所得额",
            "税前扣除",
            "资产税务处理"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 435,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "tax-ch-05",
          "number": 5,
          "title": "个人所得税法",
          "printedStart": 257,
          "startPage": 266,
          "endPage": 364,
          "goals": [
            "先识别所得项目，再按题设考虑扣除与税额。"
          ],
          "prerequisites": [
            "税法总论"
          ],
          "keyTerms": [
            "所得项目",
            "应纳税所得额",
            "扣除"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 495,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "tax-ch-06",
          "number": 6,
          "title": "城市维护建设税法和烟叶税法",
          "printedStart": 356,
          "startPage": 365,
          "endPage": 374,
          "goals": [
            "区分不同税费的征收对象和计税依据。"
          ],
          "prerequisites": [
            "增值税法",
            "消费税法"
          ],
          "keyTerms": [
            "城市维护建设税",
            "烟叶税",
            "教育费附加"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 50,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "tax-ch-07",
          "number": 7,
          "title": "关税法和船舶吨税法",
          "printedStart": 366,
          "startPage": 375,
          "endPage": 403,
          "goals": [
            "识别进出口环节相关税种并理解完税价格。"
          ],
          "prerequisites": [
            "税法总论"
          ],
          "keyTerms": [
            "关税",
            "完税价格",
            "进出口税则"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 145,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "tax-ch-08",
          "number": 8,
          "title": "资源税法和环境保护税法",
          "printedStart": 393,
          "startPage": 404,
          "endPage": 433,
          "goals": [
            "比较资源与环境相关税种的征税对象和计税思路。"
          ],
          "prerequisites": [
            "税法总论"
          ],
          "keyTerms": [
            "资源税",
            "环境保护税"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 150,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "tax-ch-09",
          "number": 9,
          "title": "城镇土地使用税法和耕地占用税法",
          "printedStart": 423,
          "startPage": 434,
          "endPage": 446,
          "goals": [
            "区分土地使用与耕地占用两个税种的适用对象。"
          ],
          "prerequisites": [
            "税法总论"
          ],
          "keyTerms": [
            "城镇土地使用税",
            "耕地占用税"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 65,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "tax-ch-10",
          "number": 10,
          "title": "房产税法、契税法和土地增值税法",
          "printedStart": 436,
          "startPage": 447,
          "endPage": 475,
          "goals": [
            "比较持有、取得及转让等环节涉及的税种。"
          ],
          "prerequisites": [
            "税法总论"
          ],
          "keyTerms": [
            "房产税",
            "契税",
            "土地增值税"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 145,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "tax-ch-11",
          "number": 11,
          "title": "车辆购置税法、车船税法和印花税法",
          "printedStart": 465,
          "startPage": 476,
          "endPage": 497,
          "goals": [
            "按购置、持有和应税凭证区分三种税的对象。"
          ],
          "prerequisites": [
            "税法总论"
          ],
          "keyTerms": [
            "车辆购置税",
            "车船税",
            "印花税"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 110,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "tax-ch-12",
          "number": 12,
          "title": "国际税收税务管理实务",
          "printedStart": 487,
          "startPage": 498,
          "endPage": 582,
          "goals": [
            "认识跨境所得、税收协定与反避税的基本问题。"
          ],
          "prerequisites": [
            "企业所得税法",
            "个人所得税法"
          ],
          "keyTerms": [
            "税收协定",
            "非居民",
            "转让定价"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 425,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "tax-ch-13",
          "number": 13,
          "title": "税收征收管理法",
          "printedStart": 572,
          "startPage": 583,
          "endPage": 676,
          "goals": [
            "从登记、申报、征收到检查梳理征管流程。"
          ],
          "prerequisites": [
            "税法总论"
          ],
          "keyTerms": [
            "税务管理",
            "税款征收",
            "税务检查"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 470,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "tax-ch-14",
          "number": 14,
          "title": "税务行政法制",
          "printedStart": 667,
          "startPage": 677,
          "endPage": 705,
          "goals": [
            "区分税务争议中处罚、复议与诉讼的基本路径。"
          ],
          "prerequisites": [
            "税收征收管理法",
            "法律基础"
          ],
          "keyTerms": [
            "行政处罚",
            "行政复议",
            "行政诉讼"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 145,
          "verification": "toc-and-page-checked"
        }
      ]
    },
    {
      "id": "law",
      "subject": "law",
      "title": "经济法",
      "filename": "2026年注会-经济法教材.pdf",
      "sha256": "f307d03d724fe69eaa84ad0aaa661d82890cd2fd939cf2cc614ee6a485d26661",
      "pages": 612,
      "isbn": "978-7-5223-4650-2",
      "edition": "2026-03 第一版",
      "publisher": "中国财政经济出版社",
      "sourceStatus": "user-provided-publisher-page-checked",
      "textQuality": "ocr-unverified",
      "chapters": [
        {
          "id": "law-ch-01",
          "number": 1,
          "title": "法律基本原理",
          "printedStart": 3,
          "startPage": 11,
          "endPage": 36,
          "goals": [
            "认识法律规范和法律关系，练习从主体、权利义务与事实识别问题。"
          ],
          "prerequisites": [],
          "keyTerms": [
            "法律关系",
            "法律行为",
            "经济法律制度"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 130,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "law-ch-02",
          "number": 2,
          "title": "基本民事法律制度",
          "printedStart": 29,
          "startPage": 37,
          "endPage": 55,
          "goals": [
            "区分法律行为、代理和诉讼时效的适用问题。"
          ],
          "prerequisites": [
            "法律基本原理"
          ],
          "keyTerms": [
            "民事法律行为",
            "代理",
            "诉讼时效"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 95,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "law-ch-03",
          "number": 3,
          "title": "物权法律制度",
          "printedStart": 47,
          "startPage": 56,
          "endPage": 94,
          "goals": [
            "区分所有权、用益物权和担保物权，梳理物权变动。"
          ],
          "prerequisites": [
            "基本民事法律制度"
          ],
          "keyTerms": [
            "物权",
            "物权变动",
            "所有权",
            "担保物权"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 195,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "law-ch-04",
          "number": 4,
          "title": "合同法律制度",
          "printedStart": 86,
          "startPage": 95,
          "endPage": 157,
          "goals": [
            "沿订立、效力、履行和违约的时间顺序分析合同。"
          ],
          "prerequisites": [
            "基本民事法律制度",
            "物权"
          ],
          "keyTerms": [
            "合同订立",
            "效力",
            "履行",
            "违约责任"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 315,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "law-ch-05",
          "number": 5,
          "title": "合伙企业法律制度",
          "printedStart": 147,
          "startPage": 158,
          "endPage": 183,
          "goals": [
            "比较普通合伙和有限合伙的主体与责任。"
          ],
          "prerequisites": [
            "民事法律行为",
            "合同"
          ],
          "keyTerms": [
            "普通合伙",
            "有限合伙",
            "解散清算"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 130,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "law-ch-06",
          "number": 6,
          "title": "公司法律制度",
          "printedStart": 173,
          "startPage": 184,
          "endPage": 252,
          "goals": [
            "辨认公司类型、股东与组织机构，并理解变更和清算。"
          ],
          "prerequisites": [
            "民事法律制度",
            "合同"
          ],
          "keyTerms": [
            "公司组织机构",
            "股东",
            "公司变更"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 345,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "law-ch-07",
          "number": 7,
          "title": "证券法律制度",
          "printedStart": 242,
          "startPage": 253,
          "endPage": 363,
          "goals": [
            "梳理证券发行与交易，并理解上市公司收购和责任。"
          ],
          "prerequisites": [
            "公司法律制度"
          ],
          "keyTerms": [
            "证券发行",
            "交易",
            "上市公司收购"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 555,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "law-ch-08",
          "number": 8,
          "title": "企业破产法律制度",
          "printedStart": 353,
          "startPage": 364,
          "endPage": 439,
          "goals": [
            "按照受理、管理、债权及重整清算流程理解破产程序。"
          ],
          "prerequisites": [
            "公司",
            "合同",
            "担保物权"
          ],
          "keyTerms": [
            "破产申请",
            "管理人",
            "债权",
            "重整"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 380,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "law-ch-09",
          "number": 9,
          "title": "票据与支付结算法律制度",
          "printedStart": 428,
          "startPage": 440,
          "endPage": 506,
          "goals": [
            "区分票据与非票据结算，识别票据行为和当事人。"
          ],
          "prerequisites": [
            "合同",
            "民事法律制度"
          ],
          "keyTerms": [
            "票据",
            "支付结算",
            "非票据结算"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 335,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "law-ch-10",
          "number": 10,
          "title": "企业国有资产法律制度",
          "printedStart": 495,
          "startPage": 507,
          "endPage": 535,
          "goals": [
            "识别国有资产管理中的登记、评估与交易环节。"
          ],
          "prerequisites": [
            "公司法律制度"
          ],
          "keyTerms": [
            "产权登记",
            "资产评估",
            "资产交易"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 145,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "law-ch-11",
          "number": 11,
          "title": "反垄断法律制度",
          "printedStart": 524,
          "startPage": 536,
          "endPage": 577,
          "goals": [
            "区分垄断协议、滥用支配地位和经营者集中。"
          ],
          "prerequisites": [
            "法律基本原理",
            "公司"
          ],
          "keyTerms": [
            "垄断协议",
            "市场支配地位",
            "经营者集中"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 210,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "law-ch-12",
          "number": 12,
          "title": "涉外经济法律制度",
          "printedStart": 566,
          "startPage": 578,
          "endPage": 612,
          "goals": [
            "认识涉外投资、贸易与外汇管理各自的适用范围。"
          ],
          "prerequisites": [
            "合同",
            "公司",
            "法律基础"
          ],
          "keyTerms": [
            "涉外投资",
            "对外贸易",
            "外汇管理"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 175,
          "verification": "toc-and-page-checked"
        }
      ]
    },
    {
      "id": "strategy",
      "subject": "strategy",
      "title": "公司战略与风险管理",
      "filename": "2026年注会-战略教材.pdf",
      "sha256": "2ddea322fc6e2f652f2d4f3d1398b99d31c07683b3a58544c7da96d7d9134a24",
      "pages": 564,
      "isbn": "978-7-5223-4651-9",
      "edition": "2026-03 第一版",
      "publisher": "中国财政经济出版社",
      "sourceStatus": "user-provided-publisher-page-checked",
      "textQuality": "ocr-unverified",
      "chapters": [
        {
          "id": "strategy-ch-01",
          "number": 1,
          "title": "战略与战略管理概述",
          "printedStart": 1,
          "startPage": 7,
          "endPage": 43,
          "goals": [
            "区分使命、目标和战略层次，理解分析、选择与实施。"
          ],
          "prerequisites": [],
          "keyTerms": [
            "使命",
            "目标",
            "战略层次",
            "战略管理"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 185,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "strategy-ch-02",
          "number": 2,
          "title": "战略分析",
          "printedStart": 38,
          "startPage": 44,
          "endPage": 111,
          "goals": [
            "从外部环境与内部资源分别收集证据，再形成综合分析。"
          ],
          "prerequisites": [
            "战略与战略管理概述"
          ],
          "keyTerms": [
            "宏观环境",
            "产业环境",
            "企业资源",
            "价值链"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 340,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "strategy-ch-03",
          "number": 3,
          "title": "战略选择",
          "printedStart": 105,
          "startPage": 112,
          "endPage": 286,
          "goals": [
            "比较三个层次的战略选择并将选择与情境对应。"
          ],
          "prerequisites": [
            "战略分析"
          ],
          "keyTerms": [
            "总体战略",
            "业务单位战略",
            "职能战略"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 600,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "strategy-ch-04",
          "number": 4,
          "title": "战略实施",
          "printedStart": 278,
          "startPage": 287,
          "endPage": 355,
          "goals": [
            "解释结构、文化和控制如何支持战略落地。"
          ],
          "prerequisites": [
            "战略选择"
          ],
          "keyTerms": [
            "组织结构",
            "企业文化",
            "战略控制",
            "数智化"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 345,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "strategy-ch-05",
          "number": 5,
          "title": "公司治理",
          "printedStart": 347,
          "startPage": 356,
          "endPage": 393,
          "goals": [
            "识别治理主体与机制，理解不同利益相关者的关系。"
          ],
          "prerequisites": [
            "公司基础",
            "战略实施"
          ],
          "keyTerms": [
            "股东",
            "董事会",
            "内部治理",
            "外部治理"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 190,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "strategy-ch-06",
          "number": 6,
          "title": "风险与风险管理概述",
          "printedStart": 385,
          "startPage": 394,
          "endPage": 412,
          "goals": [
            "区分风险事件、原因与影响，理解管理目标。"
          ],
          "prerequisites": [
            "战略与战略管理概述"
          ],
          "keyTerms": [
            "风险",
            "风险要素",
            "风险管理目标"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 95,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "strategy-ch-07",
          "number": 7,
          "title": "风险管理的流程、体系与方法",
          "printedStart": 404,
          "startPage": 413,
          "endPage": 468,
          "goals": [
            "按识别、评估、应对和监控梳理流程。"
          ],
          "prerequisites": [
            "风险与风险管理概述"
          ],
          "keyTerms": [
            "风险识别",
            "评估",
            "应对",
            "风险管理体系"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 280,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "strategy-ch-08",
          "number": 8,
          "title": "企业面对的主要风险与应对",
          "printedStart": 459,
          "startPage": 469,
          "endPage": 513,
          "goals": [
            "为不同类型风险匹配应对思路，并说明剩余不确定性。"
          ],
          "prerequisites": [
            "风险管理流程",
            "战略分析"
          ],
          "keyTerms": [
            "战略风险",
            "市场风险",
            "财务风险",
            "运营风险"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 225,
          "verification": "toc-and-page-checked"
        }
      ]
    },
    {
      "id": "finance",
      "subject": "finance",
      "title": "财务成本管理",
      "filename": "2026年注会-财管教材.pdf",
      "sha256": "b88e61d31fdfd60df82afcd653ab18ab87edc5f9772f7164711932ece947be57",
      "pages": 547,
      "isbn": "978-7-5223-4652-6",
      "edition": "2026-03 第一版",
      "publisher": "中国财政经济出版社",
      "sourceStatus": "user-provided-publisher-page-checked",
      "textQuality": "ocr-unverified",
      "chapters": [
        {
          "id": "finance-ch-01",
          "number": 1,
          "title": "财务管理概述",
          "printedStart": 1,
          "startPage": 9,
          "endPage": 40,
          "goals": [
            "了解企业投融资与营运活动以及财务目标的基本关系。"
          ],
          "prerequisites": [],
          "keyTerms": [
            "财务目标",
            "金融市场",
            "财务管理"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 160,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "finance-ch-02",
          "number": 2,
          "title": "财务报表分析和财务预测",
          "printedStart": 33,
          "startPage": 41,
          "endPage": 87,
          "goals": [
            "读取报表并区分偿债、营运、盈利等分析口径。"
          ],
          "prerequisites": [
            "会计报表基础"
          ],
          "keyTerms": [
            "财务比率",
            "财务预测",
            "资本需求"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 235,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "finance-ch-03",
          "number": 3,
          "title": "价值评估基础",
          "printedStart": 80,
          "startPage": 88,
          "endPage": 131,
          "goals": [
            "理解现金流时点和折现，区分风险与报酬。"
          ],
          "prerequisites": [
            "基础代数",
            "财务管理概述"
          ],
          "keyTerms": [
            "利率",
            "货币时间价值",
            "风险与报酬"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 220,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "finance-ch-04",
          "number": 4,
          "title": "资本成本",
          "printedStart": 124,
          "startPage": 132,
          "endPage": 151,
          "goals": [
            "分辨不同资金来源的成本，理解加权平均资本成本的用途。"
          ],
          "prerequisites": [
            "价值评估基础"
          ],
          "keyTerms": [
            "债务资本成本",
            "股权资本成本",
            "加权平均资本成本"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 100,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "finance-ch-05",
          "number": 5,
          "title": "投资项目资本预算",
          "printedStart": 144,
          "startPage": 152,
          "endPage": 183,
          "goals": [
            "按时点整理项目现金流，理解评价方法及敏感性分析。"
          ],
          "prerequisites": [
            "价值评估基础",
            "资本成本"
          ],
          "keyTerms": [
            "净现值",
            "现金流量",
            "折现率",
            "敏感性"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 160,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "finance-ch-06",
          "number": 6,
          "title": "期权价值评估",
          "printedStart": 174,
          "startPage": 184,
          "endPage": 228,
          "goals": [
            "识别买卖权的权利义务，理解估值输入与实物期权。"
          ],
          "prerequisites": [
            "价值评估基础"
          ],
          "keyTerms": [
            "期权",
            "执行价格",
            "金融期权",
            "实物期权"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 225,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "finance-ch-07",
          "number": 7,
          "title": "企业价值评估",
          "printedStart": 218,
          "startPage": 229,
          "endPage": 251,
          "goals": [
            "比较评估对象和主要方法，注意现金流与折现率口径一致。"
          ],
          "prerequisites": [
            "价值评估基础",
            "报表分析"
          ],
          "keyTerms": [
            "企业价值",
            "现金流量",
            "相对价值"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 115,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "finance-ch-08",
          "number": 8,
          "title": "资本结构",
          "printedStart": 241,
          "startPage": 252,
          "endPage": 274,
          "goals": [
            "区分债务与权益结构，理解杠杆对风险与收益的影响。"
          ],
          "prerequisites": [
            "资本成本"
          ],
          "keyTerms": [
            "资本结构",
            "杠杆",
            "筹资决策"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 115,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "finance-ch-09",
          "number": 9,
          "title": "长期筹资",
          "printedStart": 264,
          "startPage": 275,
          "endPage": 317,
          "goals": [
            "比较长期债务、股权、混合及租赁筹资。"
          ],
          "prerequisites": [
            "资本成本",
            "资本结构"
          ],
          "keyTerms": [
            "债务筹资",
            "股权筹资",
            "租赁筹资"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 215,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "finance-ch-10",
          "number": 10,
          "title": "股利分配、股票分割与股票回购",
          "printedStart": 307,
          "startPage": 318,
          "endPage": 336,
          "goals": [
            "辨认三类股东分配与资本安排，区分其基本影响。"
          ],
          "prerequisites": [
            "公司股权",
            "长期筹资"
          ],
          "keyTerms": [
            "股利政策",
            "股票分割",
            "股票回购"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 95,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "finance-ch-11",
          "number": 11,
          "title": "营运资本管理",
          "printedStart": 326,
          "startPage": 337,
          "endPage": 370,
          "goals": [
            "区分营运资本各组成，理解流动性与成本的取舍。"
          ],
          "prerequisites": [
            "财务报表",
            "时间价值"
          ],
          "keyTerms": [
            "现金",
            "应收账款",
            "存货",
            "短期债务"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 170,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "finance-ch-12",
          "number": 12,
          "title": "成本管理会计的基础概念和基本理论",
          "printedStart": 360,
          "startPage": 371,
          "endPage": 379,
          "goals": [
            "区分成本概念与分类，了解其服务的管理决策。"
          ],
          "prerequisites": [
            "会计基础"
          ],
          "keyTerms": [
            "成本分类",
            "管理决策",
            "成本管理会计"
          ],
          "difficulty": "foundation",
          "estimatedMinutes": 45,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "finance-ch-13",
          "number": 13,
          "title": "产品成本计算",
          "printedStart": 369,
          "startPage": 380,
          "endPage": 407,
          "goals": [
            "跟踪成本归集分配，比较不同产品成本计算方法。"
          ],
          "prerequisites": [
            "成本基础概念"
          ],
          "keyTerms": [
            "成本归集",
            "成本分配",
            "品种法",
            "分批法"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 140,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "finance-ch-14",
          "number": 14,
          "title": "标准成本法",
          "printedStart": 397,
          "startPage": 408,
          "endPage": 418,
          "goals": [
            "比较标准成本与实际成本，理解差异分析的方向。"
          ],
          "prerequisites": [
            "产品成本计算"
          ],
          "keyTerms": [
            "标准成本",
            "成本差异"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 55,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "finance-ch-15",
          "number": 15,
          "title": "作业成本法和生命周期成本法",
          "printedStart": 408,
          "startPage": 419,
          "endPage": 439,
          "goals": [
            "理解成本动因与作业分配，并认识生命周期视角。"
          ],
          "prerequisites": [
            "成本分类",
            "产品成本计算"
          ],
          "keyTerms": [
            "作业",
            "成本动因",
            "生命周期成本"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 105,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "finance-ch-16",
          "number": 16,
          "title": "本量利分析",
          "printedStart": 429,
          "startPage": 440,
          "endPage": 462,
          "goals": [
            "将销量、成本和利润放在一致假设下分析保本。"
          ],
          "prerequisites": [
            "成本分类",
            "基础代数"
          ],
          "keyTerms": [
            "变动成本",
            "边际贡献",
            "保本"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 115,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "finance-ch-17",
          "number": 17,
          "title": "短期经营决策",
          "printedStart": 452,
          "startPage": 463,
          "endPage": 478,
          "goals": [
            "识别决策相关信息，比较不同方案的增量影响。"
          ],
          "prerequisites": [
            "成本分类",
            "本量利分析"
          ],
          "keyTerms": [
            "相关成本",
            "生产决策",
            "定价"
          ],
          "difficulty": "advanced",
          "estimatedMinutes": 80,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "finance-ch-18",
          "number": 18,
          "title": "全面预算",
          "printedStart": 468,
          "startPage": 479,
          "endPage": 498,
          "goals": [
            "理解预算之间的衔接并区分营业和财务预算。"
          ],
          "prerequisites": [
            "成本基础",
            "财务报表"
          ],
          "keyTerms": [
            "营业预算",
            "财务预算",
            "预算编制"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 100,
          "verification": "toc-and-page-checked"
        },
        {
          "id": "finance-ch-19",
          "number": 19,
          "title": "责任会计",
          "printedStart": 488,
          "startPage": 499,
          "endPage": 515,
          "goals": [
            "区分成本中心、利润中心与投资中心的责任。"
          ],
          "prerequisites": [
            "成本管理",
            "全面预算"
          ],
          "keyTerms": [
            "责任中心",
            "责任成本",
            "内部转移价格"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 85,
          "verification": "toc-checked-page-estimated"
        },
        {
          "id": "finance-ch-20",
          "number": 20,
          "title": "业绩评价",
          "printedStart": 505,
          "startPage": 516,
          "endPage": 533,
          "goals": [
            "认识财务和非财务指标，避免仅凭单一指标评价。"
          ],
          "prerequisites": [
            "责任会计",
            "财务报表分析"
          ],
          "keyTerms": [
            "关键绩效指标",
            "经济增加值",
            "平衡计分卡"
          ],
          "difficulty": "intermediate",
          "estimatedMinutes": 90,
          "verification": "toc-and-page-checked"
        }
      ]
    }
  ]
} as const;
