---
name: flight-crawler-ai-dev
description: 随心飞模型、提示词、LangGraph、Langfuse开发与效果评估。
---
# AI 改动以真实边界与隔离测试为起点

1. 读 [route 领域约束](../../rules/route-domain.md)，区分正式对话助手、确定性航班查询和独立行程实验；不要因实验改写网站正式会话。
2. 先读本仓源码和锁定依赖版本。修改 Langfuse SDK、上报或远端 prompt 前，查看 [官方文档索引](https://langfuse.com/llms.txt) 对应当前版本文档；不要求安装某台机器上的通用 Langfuse skill。模型调用封装见 [DeepSeek adapter](../../../backend/src/modules/route/deepseek-trip-model.ts)，观测白名单见 [trip telemetry](../../../backend/src/modules/route/trip-telemetry.ts)。
3. 用合成旅行请求写失败测试。保留安全默认日期、条件校验和真实航班工具结果；没有覆盖、没有匹配与执行失败分开判断，不靠修改用户约束来制造命中。
4. 按 [测试技能](../flight-crawler-test/SKILL.md) 运行模型、会话、预算、prompt、遥测及浏览器回归。默认不需要供应商密钥；fixture 通过不是模型效果验收。
5. 需要真实效果测试时先确认本次授权、托管模型、环境与预算；只用合成需求，不把真实用户对话上传给模型或评估平台。保留账本预留/结算和失败占额规则，不为跑分提高生产限额。执行及诊断走 [AI 运维](../flight-crawler-ai-logs/SKILL.md)。
6. Langfuse Japan 的凭证只从授权进程环境或平台注入。CLI 使用 `npx @langfuse/cli api help` 先发现 schema，再做小窗口查询；不会自动读取 dotenv。更改生产 prompt、观测设置或发起真实模型调用均单独确认授权。

验收同时记录工具是否执行、查询条件是否准确、快照覆盖、实际结果和耗时；不以“有文字回复”替代正确性，也不以 Langfuse 成本估计替代金额账本。
