# 知衡 CPA 主应用

当前0.4.0学习中心版，以原0.2.0为基线。原始源码包与发行包保留。

请从工作区根目录执行npm命令；当前依赖锁以根package-lock.json为准，导入的pnpm文件是历史来源材料。

- [当前启动与开发说明](../../README.md)
- [学习中心与UI交付](../../docs/product/learning-center-0.4.0.md)
- [0.3.0合并及验证](../../docs/product/zhiheng-merge-0.3.0.md)
- [固定产品约束](../../docs/product/project-baseline-v1.md)

client为原知衡UI，server为内置本机服务，desktop为桌面入口，shared为本机契约。账号扩展通过固定本机端点接入services/api；本机学习不依赖账号。用户数据目录仍为%APPDATA%/ZhihengCPA/data。
