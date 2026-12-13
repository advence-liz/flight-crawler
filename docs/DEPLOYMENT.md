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

## 密码注册不验证邮箱，找回必须明确确认

代码在既有 Better Auth 与账号 PostgreSQL 上增加邮箱密码注册/登录，保留 GitHub 登录；不要求邮件发送、独立域名或新增付费服务。密码长度为 12–128，注册邮箱仅作为登录标识，不会据此自动关联同邮箱账号或授予管理员权限；管理员仍要求服务器确认的已验证邮箱。

| 操作 | 必须提供 | 成功后的边界 |
|---|---|---|
| 注册 | 邮箱、密码、显示名称 | 创建独立身份；五个独立 128-bit 恢复码只显示一次 |
| 重新生成恢复码 | 当前真实登录会话与密码 | 全部旧恢复码失效，新组只显示一次 |
| 恢复码重置 | 邮箱、一个有效恢复码、新密码 | 必须重新登录；旧会话、CLI 会话、已批准待兑换授权、MCP Token、旧恢复码及找回凭据失效 |
| GitHub 找回 | GitHub 已验证的同邮箱归属，随后明确确认新密码与绑定 | 回调仅产生短期 HttpOnly 证明，不直接登录；确认时替换该账号原有 GitHub 关联，不抢占其他用户的 GitHub 身份 |

重置保留原用户与额度身份、行程对话及业务数据。数据库只存恢复码的分域 HMAC，不存原文；关闭展示后不能补看旧码。沿用各项目独立的 `SITE_AUTH_SECRET` 与 GitHub OAuth 配置，不能共享其他站点的账号、密钥或 Cookie；密钥轮换会影响会话与恢复材料，需另行授权。

认证写入采用独立、跨实例串行的数据库锁通道，避免重置与旧凭据签发交错；SDK 查询使用另一个连接池，繁忙时限时拒绝，不使用航班或对话写入锁。这是低流量场景的取舍，不是大规模并行认证方案。

`npm test` 包含真实 PostgreSQL 恢复/竞态测试与真实 Nest/浏览器账号流程；供应商网络使用本地 fixture。真实 GitHub 正向授权与邮箱归属找回仍须指定测试身份单独验收，fixture 与线上负向测试不能替代它。

## 数据库容量监控与 checkpoint 清理默认按生产日程运行

管理员页面 `/#/database-budget` 显示本 PostgreSQL 数据库的大小、占用最大的表、每日采样和有限历史的线性增长预测；共享连接用途合并显示。它不是 Neon 项目/分支总量或账单，CU-hours 与出网显示不可用，应另查平台 Usage。预算阈值是应用配置，不是服务商额度或阻止写入的硬闸门；不能据此保证免费运营永不超限。

生产模式默认开启，启动完成 60 秒后补跑一次，之后每天北京时间 14:15 先执行窄范围清理，再采样；开发/测试默认关闭。构造服务和启动不会立即连接或删除，页面只手动刷新，成功采样缓存五分钟，每库每日保留一条、最多 35 天。维护依赖后端进程存活，不是外部保活服务；休眠期间的日程不会执行，启动补跑和手动预览可补充检查。只保存字节数和时间，不保存连接串、用户资料或对话。原有 `DATA_RETENTION_*` 通用任务保持独立且默认关闭。

| 配置 | 默认值 | 约束 |
|---|---|---|
| `DATABASE_BUDGET_ENABLED` | 生产 `true`，其他 `false` | 监控与日程总开关 |
| `CHECKPOINT_PRUNING_ENABLED` | 生产 `true`，其他 `false` | 窄范围清理开关；关闭后仍可监控 |
| `DATABASE_BUDGET_MB` | `768` | 应用存储预算，单位 MiB |
| `DATABASE_BUDGET_WARNING_MB` / `DATABASE_BUDGET_CRITICAL_MB` | `400` / `640` | 严格满足警告 < 严重 < 预算 |
| `CHECKPOINT_MIN_AGE_HOURS` | `24` | 只考虑超过此年龄的版本 |
| `CHECKPOINT_KEEP_LATEST` | `2` | 每个线程/namespace 至少保留最新两份，即使已不活跃 |
| `CHECKPOINT_MAX_THREADS` / `CHECKPOINT_MAX_DELETE` | `50` / `1000` | 每轮上限，不可超出；辅助 blob/write 各最多 10000 条 |

清理只涉及 `trip_chat.checkpoints`、`checkpoint_blobs`、`checkpoint_writes`：用全局及账号数据库锁跳过活跃写入，保留所有存活版本引用的 blob，以及存活版本及其父 checkpoint 的写记录。完整业务历史、已保存行程、个人偏好、金额账本、账号和 stream 去重墓碑都不删除。异常/过大元数据或需要父级/祖先链的子图、delta checkpoint 跳过，不猜测恢复依赖；不运行全库 VACUUM，不保证删除后物理文件立即缩小。

手动清理需要真实管理员、同源写请求、预览后再次确认；服务端在持锁删除前重验身份。预览不锁定后续数据，执行数量可能变化；超时或断网后先刷新核对，再重新预览，不自动重试删除。定时维护和手动清理均有 30 秒总期限及数据库语句/锁超时，失败不显示为零用量或健康。

清理结果与日志增加本批候选、已检查线程/记录，以及忙碌、格式异常、未支持结构、超大、无可删项和批次上限暂缓的诊断。计数只覆盖现有有限查询，记录数包含用于判断超限的一个 sentinel，不是全数据库规模；维护锁忙碌或表缺失只显示跳过原因，失败目标不伪造诊断计数。

stream 回放在 PostgreSQL 中按游标筛选新增事件，只传回增量和必要元数据；完整事件总数仍用于游标校验。过期或越界请求不传回历史载荷，不删除记录或改变去重语义。该优化减少数据库到后端的返回数据及 Node 解析量，不减少已存数据，也不能据此推算 Neon CU-hours 或实际账单。

完整对话、旧 Store 副本与金额账本的长期增长按[可恢复归档方案（待审核）](DATABASE_ARCHIVE_PROPOSAL.html)处理。本轮不执行生产迁出、归档删除或新接存储服务；Neon 平台用量保持手动核对。归档目的地、期限及恢复标准需批准，恢复演练通过后还要单独授权释放热副本。

## 通用历史清理默认关闭，启用后先预演再授权删除

独立维护任务每小时北京时间第 23 分钟执行，不依赖爬虫开关，不在启动时立即清理。默认不连接 PostgreSQL 或操作 SQLite；配置只通过已授权的后端进程环境设置，不把生产连接复制到本地。

| 设置 | 默认值 | 含义 |
|---|---|---|
| `DATA_RETENTION_ENABLED` | `false` | `true` 才运行维护任务 |
| `DATA_RETENTION_DRY_RUN` | `true` | 只统计待清理数量；删除还需显式设为 `false` |
| `DATA_RETENTION_CONVERSATION_DAYS` | `30` | 旧 checkpoint 保留天数；全部版本过期时可清空 checkpoint，不删除完整业务历史 |
| `DATA_RETENTION_USAGE_DAYS` | `90` | 日次数保留天数，按北京时间日界计算 |
| `DATA_RETENTION_LOG_DAYS` | `30` | 爬虫日志保留天数，跳过 `running` |
| `DATA_RETENTION_SQLITE_WARN_MB` | `64` | SQLite 主文件与 WAL/SHM 合计告警阈值，单位 MiB |
| `DATA_RETENTION_POSTGRES_WARN_MB` | `400` | 每个已配置 PostgreSQL 数据库的大小告警阈值，单位 MiB；不是服务商额度 |

- SQLite 删除北京时间今天之前的航班、已过期缓存和旧日志。普通表每轮最多 500 条；航班变更时同一事务清空全部查询缓存。保留今天航班，不在线运行全库 `VACUUM`。
- 对话按写入使用的同一账号锁跳过活跃写入，每轮最多检查 100 个候选会话。仍有近期写入的会话只剪除过期历史 checkpoint，保留各 namespace 最新状态及恢复依赖；不会清空仍在使用的最新状态。
- 日次数仅清理 `flight_mcp_daily_quota`、`flight_trip_regression_daily`、`flight_site_daily_email`、`flight_site_daily_chat`、`flight_mcp_user_daily_usage`，每表每轮最多 500 条。账号、Token、会话登录与 `trip_ai_*` 金额账本不在删除范围。
- 日志仅记录数据源角色、预演标记、数量和字节阈值，不记录连接串、账号或对话。超过阈值发出 `storage` 警告；默认单轮 30 秒取消，数据库另设锁与语句超时，多个实例用数据库锁互斥。

生产启用和取消预演分别需要明确授权：先检查预演数量、配置对应的数据源及可恢复备份，再允许删除。删除使数据库页可复用，不保证物理文件立即缩小；SQLite 离线发布链路仍负责压缩，PostgreSQL 空间回收依赖托管库自身维护。当前实现与隔离测试见 [maintenance 模块](../backend/src/modules/maintenance/retention.service.ts)。

## 数据恢复不能混用 SQLite 与 PostgreSQL

- 航班快照在 SQLite，来自 data 分支；本地安全开发使用副本，不写受跟踪的初始快照。
- 网站账号、会话、MCP、用户次数、模型金额和 LangGraph checkpoint 在各自 PostgreSQL 连接中；替换航班库不恢复这些数据。
- TypeORM synchronize 仅描述航班实体自动同步，不是 PostgreSQL 的通用迁移工具。变更持久化机制前，验证隔离库初始化、锁和旧数据处理。
- 没有验证独立备份及恢复过程，不声称已完成备份。生产写 SQL、重爬、改配额、恢复或轮换凭证都需要本次明确授权。

旧 PM2/Nginx 与“把整个系统切到 PostgreSQL”的说明不是当前架构，不再作为部署步骤。若要迁移生产托管平台，应另做数据、权限、预算与发布链路验证，不把新电脑开发迁移当成生产迁移。
