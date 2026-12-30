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

需要执行 CI 回归时先区分无凭证隔离、生产只读、生产 MCP 和付费 Trip lane。对应 [Flight regression](../.github/workflows/flight-regression.yml) 与 [Trip regression](../.github/workflows/trip-regression.yml)。其中 `production-mcp` 是可选人工验证：默认不长期配置专用 MCP fixture Token，触发条件和临时发放/撤销流程见测试技能的回归说明。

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

## 游客体验复用网站认证配置

未登录访客在 `SITE_AUTH_ENABLED=true`、已有 `SITE_AUTH_SECRET` 和 `SITE_AUTH_ORIGIN` 且全站 AI 开关开启时，可以看到「体验行程助手」。服务端签发 `Path=/api/routes/ai-trip/guest` 的 HttpOnly、SameSite=Lax 匿名 Cookie，并用其 HMAC 后的网络地址做辅助限流；在 `FLIGHT_MCP_QUOTA_DATABASE_URL` 中新增 `flight_site_guest_daily_chat` 与 `flight_site_guest_ip_daily_chat` 两张计数表，不保存原始 IP。默认每设备每天 20 次、每网络每天 60 次，按北京时间切日；单后端实例最多同时 1 个游客请求。游客不读取或写入长期个人偏好，不开放会话列表、重命名、归档、删除或历史列表恢复接口（仅可按同一签名 Cookie 读取当前请求的 journal 流恢复），仍通过正式会话去重、Langfuse 脱敏规则和全站模型金额账本归因；管理员「AI 设置」的 `chat` 开关和全站预算为 0 会立即停止新的游客调用。部署入口已为 Render 单层代理设置 `trust proxy`，若调整代理层数需同步复核网络限流。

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

完整聊天记录按下面的 90 天基础清理运行；可恢复归档仅保留为[未启用的后续方案](DATABASE_ARCHIVE_PROPOSAL.html)，不接入 R2，也不作为清理前置条件。Neon 平台总存储、CU-hours 和出网继续手动核对。

## 完整聊天记录保留 90 天，恢复功能关闭

用户已确认并授权部署：完整聊天原文与回复超过 90 天后清理，应用不提供过期原文恢复。`DATA_RETENTION_CONVERSATION_DAYS=30` 的 checkpoint 配置及已有安全增量清理保持不变；不是把完整聊天保留期改成 30 天。账号、额度、金额账本、个人偏好和已保存行程不随聊天载荷删除。

| 配置 | 默认值 | 作用 |
|---|---|---|
| `HISTORY_RETENTION_ENABLED` | 生产 `true`；开发/测试 `false` | 完整聊天清理总开关，与爬虫及旧通用任务独立 |
| `HISTORY_RETENTION_DRY_RUN` | `false` | 显式 `true` 时只统计，不清除原文 |
| 保留期 / 单轮上限 | 90 天 / 50 个线程、每线程 100 条 | 固定有界批次，不允许请求随意缩短保留期 |

生产启动 120 秒后补跑，之后每 6 小时在北京时间第 45 分钟运行。新记录由数据库写入 `recorded_at`；迁移自旧 Store 的记录沿用原 `created_at`。已有业务记录没有逐条时间时，以会话最后活动时间作为保守上界，仅回填一次，不随新聊天延长已回填的期限。未知时间的旧消息可能获得额外保留窗口；忙碌、未完成偏好写入或异常格式跳过，不能把 90 天说成精确到秒的全库硬上限。

清理将完整载荷替换为轻量过期标记，保留原序号、消息 ID 和唯一索引。旧 ID 重放返回 `410 HISTORY_EXPIRED`，不重新计次或调用模型；分页跳过过期载荷，保持原序号和稳定游标。完全过期的会话只显示说明，不能继续发送或恢复原文，用户可新建对话；已保存行程仍可查看。仅当标题仍等于被清除的首条消息摘要时替换标题，手动改过的标题保留。

同一账号锁与全局维护锁防止跨实例重复操作，检查时间外置用于公平轮转。尚未访问账号的旧 Store-only 轮次也进入候选，仅迁入有会话头可核验的有界旧批次，不提前标记完整迁移完成，后续新消息和已保存计划仍走原迁移路径。清理前逐条证明 checkpoint 中的完成回复已完整落入业务历史；缺失或不同则跳过，防止删除唯一可恢复的付费回复。持锁复验后，原文、已逐条证明相同的旧 Store 副本、对应的已过期 stream 载荷与失效摘要/checkpoint 状态在同一事务更新；未映射或内容不同的旧副本不猜测删除。stream 事件载荷可清空，去重键、账本与已保存计划仍保留。当前缓存受影响时从剩余业务历史重建，不调用模型补造；存在未完成偏好/请求状态时保守跳过。摘要锚点按真实消息序号验证，不再假设清理后的序号连续。

`GET /api/admin/history-retention` 查询配置及最近结果，`POST` 同路径接受 `mode=preview|apply`；执行须 `confirm=expire-history`、真实管理员、同源请求，持锁清理前重验身份。预览不清除或回填数据。30 秒取消信号、数据库语句/锁超时和固定并发限制防止无限维护；超时或断网后先核对结果，不自动重试不可逆清理。不运行全库 VACUUM，也不保证物理文件立即缩小。

`npm test` 包含真实 PostgreSQL 的过期、稀疏序号、去重、摘要恢复、未完成记忆保护与旧副本测试，以及真实 Better Auth/Chrome 的 90 天清理浏览器链路。邮件和模型响应使用本地 fixture，不调用付费模型。上线后仍须核对实际提交、公开页面保留说明、访客鉴权及生产维护日志。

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
