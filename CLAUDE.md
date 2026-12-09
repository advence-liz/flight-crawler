# Flight crawler

NestJS + React 的随心飞航班查询与行程助手。先读项目内入口，不依赖个人记忆、全局 skill 或临时文件。

## 按任务加载项目技能

| 任务 | 入口 |
|---|---|
| 新电脑、安装、启动、开发、模块改动 | [flight-crawler-dev](.claude/skills/flight-crawler-dev/SKILL.md) |
| 单测、浏览器回归、干净环境验收、线上测试边界 | [flight-crawler-test](.claude/skills/flight-crawler-test/SKILL.md) |
| 模型、提示词、LangGraph、Langfuse 接入与评估 | [flight-crawler-ai-dev](.claude/skills/flight-crawler-ai-dev/SKILL.md) |
| 生产问题排查与运维分流 | [flight-crawler-ops](.claude/skills/flight-crawler-ops/SKILL.md) |
| 项目自维护审计、新机验收改造、将方法复用到其他项目 | [project-self-maintenance](.claude/skills/project-self-maintenance/SKILL.md) |

## 开发边界

- 代码修改放在独立 git worktree；共享 stash 按唯一标识及 SHA 操作，避免取走其他任务的工作。
- 先定位根因、写失败测试，再实现；交付前运行受影响测试，UI 修改还要实际打开浏览器验证。
- 默认使用根目录的安全开发入口；直接运行 backend 的旧命令可能读取 dotenv，不适合作为无凭证验收。
- 运行时与依赖以 `.nvmrc`、package engines 和 lockfile 为准；版本要求由工具检查，不在这里重复维护。
- 默认不部署、不重爬、不替换数据库、不改额度、不写生产 SQL、不调用付费模型；执行前确认本次授权范围。
- 凭证仅经授权进程环境或平台密钥管理使用；不读取 dotenv 寻找生产凭证，不打印、不写文件、不进参数或提交。
- 网站管理员依赖真实登录会话与已验证邮箱；不要添加共享 Token、伪造 Cookie 或测试登录后门。

## 数据边界

| 数据 | 存储与用途 |
|---|---|
| 航班与查询缓存 | SQLite；默认开发入口复制到 `.local/dev/flights.db`，不写受跟踪快照 |
| 网站账号、MCP 凭据、用户次数 | Neon PostgreSQL：`FLIGHT_MCP_QUOTA_DATABASE_URL` |
| 模型金额账本 | PostgreSQL：`TRIP_AI_BUDGET_DATABASE_URL` |
| LangGraph 对话 | `TRIP_CHAT_DATABASE_URL`，未配置时复用金额账本连接；`trip_chat` schema |
| AI 观测 | Langfuse Japan，仅白名单诊断摘要，不是用户对话或金额账本 |

SQLite 的 TypeORM 自动同步不等于 PostgreSQL 迁移；账号、预算和 checkpoint 各有初始化及锁机制。

## 模块约束按路径加载

- [助手、会话、认证、MCP、预算与观测](.claude/rules/route-domain.md)
- [航班、机场与爬虫数据](.claude/rules/flight-data.md)
- 前端 API 保持同源 `/api`；网站 HttpOnly 会话依赖同源代理，不能把 worktree 端口切换做成跨源请求。
- 历史需求和爬虫研究位于 `docs/`；当前开发、权限和部署以本入口链接的技能、源码与工作流为准。

## 机器可执行入口

在仓库根目录运行：

```bash
npm run bootstrap
npm run doctor
npm run dev
npm run test:contracts
npm run test:startup
npm test
```

安装与故障处理见 [快速开始](docs/QUICK_START.md)，平台重授权见 [部署与运维](docs/DEPLOYMENT.md)。
