---
name: flight-crawler-ops
description: 随心飞项目整体运维入口。用于查看项目基建、跨域排障、判断该查哪个系统或验证整站健康。具体流程按域进入发布、数据库、航班数据或 AI 日志技能。默认只读。
---

# 随心飞运维：先找故障所在系统

前端是 Render 静态站，Nest 后端运行在 Render Singapore。SQLite 是航班快照；Neon 是持久业务库；DeepSeek 是托管模型；Langfuse Japan 保存 AI 观测。历史 PM2/Nginx 文档不是当前生产部署说明。

| 现象或目标 | 进入对应技能 |
|---|---|
| 新电脑安装、平台重新授权、开发启动 | [开发技能](../flight-crawler-dev/SKILL.md)；平台安装与授权见[部署指南](../../../docs/DEPLOYMENT.md) |
| 隔离测试、浏览器回归、迁移验收 | [测试技能](../flight-crawler-test/SKILL.md) |
| 发布、核对线上 SHA、页面访问、API rewrite、OAuth 回调或 Render 请求日志 | [`/flight-crawler-release`](../flight-crawler-release/SKILL.md) |
| 核对 Neon 连接、登录持久化、MCP/用户次数、全站金额账本、对话检查点 | [`/flight-crawler-db`](../flight-crawler-db/SKILL.md) |
| 航班过期、日期覆盖、爬取失败、`data` 分支与本地 SQLite | [`/flight-crawler-data`](../flight-crawler-data/SKILL.md) |
| 模型可用性、Langfuse Trace/Sessions、提示词版本、搜索命中、观测没上报 | [`/flight-crawler-ai-logs`](../flight-crawler-ai-logs/SKILL.md) |

跨域事件先确认环境、时间窗和实际部署版本。然后按症状缩小范围：页面/API 不通先查发布和同源代理；航班空先看快照覆盖，再看工具是否执行；助手无响应先核对开关、认证和配额，再查 Trace 与 Render；金额异常以 Neon 账本为准，不用 Langfuse 估价代替。

默认只读。不因排障顺手部署、回滚、重爬、改配额、替换数据库或触发付费模型调用。需要写入或调用生产模型时，须有本次明确授权；凭证只通过授权进程环境或平台密钥管理，不写进日志、命令参数或提交。
