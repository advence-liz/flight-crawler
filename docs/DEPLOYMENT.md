# 部署与运维入口

当前生产为 Render 前后端 + Neon 持久数据 + 托管 DeepSeek + Langfuse Japan；新电脑只需重新授权管理工具，不迁移生产密钥文件或个人登录 Cookie。

| 工作 | 唯一操作入口 |
|---|---|
| 安装、启动、离线业务开发 | [快速开始](QUICK_START.md) |
| 判断故障属于哪个系统 | [运维入口](../.claude/skills/flight-crawler-ops/SKILL.md) |
| 发布、回滚与线上 SHA 核验 | [发布技能](../.claude/skills/flight-crawler-release/SKILL.md) |
| Neon、账号、额度与会话存储 | [数据库技能](../.claude/skills/flight-crawler-db/SKILL.md) |
| 航班快照与爬取 | [数据技能](../.claude/skills/flight-crawler-data/SKILL.md) |
| 模型、预算与 Langfuse | [AI 运维](../.claude/skills/flight-crawler-ai-logs/SKILL.md) |

## 本地不依赖生产授权，运维时才恢复权限

| 平台 | 新电脑的恢复方式 | 不应复制的内容 |
|---|---|---|
| GitHub | 安装 `gh`，交互 `gh auth login`；核对仓库与当前身份、权限；Git 提交身份和 SSH push 权限另外确认 | 旧机器 gh 配置、Token、个人 SSH 私钥或全局账号覆盖 |
| Render | 用本人账号登录 Dashboard；需要 CLI 时按官方 [CLI 文档](https://render.com/docs/cli) 安装并重新认证，先验证 `render whoami` | CLI 凭证文件、完整 Environment 导出 |
| Neon | Console 重新登录，核对项目、分支、数据库与角色；连接只注入已授权进程或平台 | 完整连接串、DB 密码或客户端配置 |
| DeepSeek | 密钥保留在 Render Environment；本地默认不需要。真实模型测试另行授权 | 密钥到 dotenv、脚本或聊天记录 |
| Langfuse Japan | 项目 Console 重新登录；查询工具使用官方 `npx @langfuse/cli`，先看 help/schema | Secret Key、真实用户对话或浏览器 profile |

不要把凭证填写进本文件或 skill。授权失败应停止对应操作；基础开发仍可继续，不得用伪造会话或共享 Token 绕过权限。

## 发布完成必须由实际版本与公开请求证明

前后端关联 GitHub main 并自动部署；按发布技能确认本次 SHA 和各服务真实状态，不重复手动触发一轮发布。前端 `/api/*` Rewrite 到后端，排在 SPA 回退之前；不是重定向。网站 OAuth 回调也使用前端公开 origin 的 `/api/auth/callback/github`。

Render 构建入口为 [render-build.sh](../render-build.sh)，它在构建时获取 data 分支；回滚代码不会自动回滚航班数据。`live` 不等于公开页面或最新航班已生效；发布后核对普通网址、API JSON 和快照新鲜度。

需要执行 CI 回归时先区分无凭证隔离、生产只读、生产 MCP 和付费 Trip lane。对应 [Flight regression](../.github/workflows/flight-regression.yml) 与 [Trip regression](../.github/workflows/trip-regression.yml)。

## 数据恢复不能混用 SQLite 与 PostgreSQL

- 航班快照在 SQLite，来自 data 分支；本地安全开发使用副本，不写受跟踪的初始快照。
- 网站账号、会话、MCP、用户次数、模型金额和 LangGraph checkpoint 在各自 PostgreSQL 连接中；替换航班库不恢复这些数据。
- TypeORM synchronize 仅描述航班实体自动同步，不是 PostgreSQL 的通用迁移工具。变更持久化机制前，验证隔离库初始化、锁和旧数据处理。
- 没有验证独立备份及恢复过程，不声称已完成备份。生产写 SQL、重爬、改配额、恢复或轮换凭证都需要本次明确授权。

旧 PM2/Nginx 与“把整个系统切到 PostgreSQL”的说明不是当前架构，不再作为部署步骤。若要迁移生产托管平台，应另做数据、权限、预算与发布链路验证，不把新电脑开发迁移当成生产迁移。
