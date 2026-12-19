# JSON 爬虫验收与生产切换状态

截至 **2026-12-15**：线上 `daily-crawl` 已切换到 JSON 策略并完成生产全量验证；修复后的生产 run `49515403623`（main `058be29`）通过覆盖门禁与健康审计并发布 `data` 分支 `ad68981`，线上后端与前端快照均已更新。首次 JSON 生产轮次（run `49475750158`）在 GitHub runner 上因超时与 SQLite 并发写失败，相关修复已合并并通过 canary 与全量复验。

## 2026-12-15～12-18 线上运行与 12-18 故障加固（2026-12-19 更新）

线上 `daily-crawl` 已于 **2026-12-15** 切换到 `CRAWLER_STRATEGY=json`。2026-12-15 之后到 12-18 的 **11 次定时任务中 10 次成功发布**，其中 **6 次依赖同轮自动恢复**（每轮补查 3～9 个失败组合，其余组合复用）。唯一失败轮次为 GitHub run **`50287637021`**（2026-12-18 11:39 UTC，main `58410b6`），未发布、线上快照保持不变。

### 12-18 失败证据与重算结果

| 证据 | 观测 |
|---|---|
| parent 日志 #1311 | 期望 3540，成功 2252、空集 1169、失败 2、未查询 117，未发布 |
| 2027-01-03 任务 #1327 | 上海虹桥两次尝试均 `schedule_http_transient` |
| 2027-01-14 任务 #1338 | 泉州两次尝试均 `schedule_http_transient` |
| 2027-01-11 任务 #1335 | 任务级失败（`errorMessage=日期任务执行失败`、`airportCount=0`），但 `details.originResults` 已持久化全部 117 个组合：79 success、37 empty、1 failed（临沂，`attempts=1`，未持久化 `errorCode`） |
| 按子日志 `originResults` 独立重算 | 期望 3540，**成功 2331、空集 1206、失败 3、未查询 0**；3537 个已确认组合可复用，只需补查 3 个失败组合 |

### 根因（修复前位置）

1. `backend/src/modules/crawler/crawler.service.ts` 的 `runRefreshCoverage` 日期任务 catch（约 2424 行）推入 `{ taskId, date, success:false, count:0 }`，缺少 `originResults`，`summarizeCoverage` 将 #1335 整日 117 个组合记为 `unqueried`，与子日志中完整逐组合结果冲突。
2. `executeDailyTask` 异常/清理路径（约 2426-2431 行）及 `completeCrawlerLog`（约 1729-1760 行）会用通用错误和 `airportCount: result.airportCount || 0` 覆盖已持久化详情/计数；`finally` 中浏览器/会话清理异常还可能让已完成结果变成 rejected。
3. 逐组合 catch 先 `updateCrawlerLog` 后设置 `row.errorCode`（约 2400-2404 行），只尝试 1 次的失败组合（如临沂）在日志中没有 `errorCode`；`crawlJsonFlightsByDate` 又把所有未分类错误折叠为 `schedule_query_failed`，混淆确定性解析错误与本地页面瞬时错误。
4. `crawler-recovery.ts` 的 `validateDonor`（约 110-116 行）与 `check-crawl-coverage.cjs` 的 `recoveryEvidence` 要求 donor 存储报告与子日志重算完全一致；12-18 donor 的 `coverageReport.unqueried=117` 与子日志重算（`failed=3, unqueried=0`）不同，恢复直接拒绝。`daily-crawl.yml`（约 239-241 行）未处理恢复 CLI 非零退出，错误 JSON 被吞入 `RESP` 后 `taskId` 解析静默退出 1。

### 已实施的修复

- **保留逐组合证据**：`runRefreshCoverage` 异常处理从已持久化子日志恢复 `originResults`（成功/空集复用、失败计入 `failed`、只把真正未尝试的记为 `unqueried`）；`completeCrawlerLog` 省略字段时不再清零已有 `airportCount`/`flightCount`/`details`；`executeDailyTask` catch/finally 的完成写入和浏览器清理失败均被捕获并记录脱敏日志，不掩盖已保存结果；不完整时继续 fail-closed 禁止发布。
- **错误分类、持久化与有界重试**：新增 `backend/src/modules/crawler/crawler-errors.ts`。任何日志写入前先设置脱敏 `errorCode`；`schedule_upstream_rejected`/`schedule_batch_rejected` 及确定性错误（`invalid_schema`、`invalid_flight`、`invalid_json`、`unavailable_date`、`missing_card`、`missing_airport_option` 等）不重试；本地页面/浏览器瞬时错误（`page_closed`、`page_error`、`trigger_failure`、`ambiguous_query`、断连/超时/网络/5xx）最多重试一次，丢弃失败 context 后以新 context 重查（浏览器断连仍重建浏览器）；不重试上游拒绝绕过限流；日志与错误消息脱敏并截断（去除 URL、Cookie/Token/Bearer 等）。旧 `schedule_query_failed` 仍保持不重试。
- **恢复校验与可读失败**：`crawler-recovery.ts` 与 `check-crawl-coverage.cjs` 以完整子日志为权威；兼容 12-18 历史形态时，仅当存储报告能由“折叠失败日期”或经核对与子证据一致的 `taskResults` 精确重算时才接受，否则拒绝；恢复只补查失败组合，不重写 donor 日志，不重爬已确认的 3537 个组合。`recover-crawl-coverage.cjs` 输出脱敏失败原因；`daily-crawl.yml` 通过 `backend/scripts/format-recovery-error.cjs` 输出脱敏截断原因与 Job Summary，并显式失败，不再静默退出。
- **只读可见性**：`frontend/scripts/regression-snapshot.mjs` 新增 `snapshot-freshness` 行，数据分支上次发布时间或公开快照超过 36 小时（可用 `SNAPSHOT_MAX_AGE_HOURS` 调整）即失败；`flight-regression.yml` 的 `snapshot-audit` 增加每日一次只读定时运行（不触发爬取、不写数据库）。告警仅依赖 GitHub Actions 默认失败通知与 Job Summary；**未实现**第三方外部通知，也未新增任何 `json-canary` 真实生产爬取。

### 新门禁期望

| 场景 | 期望 |
|---|---|
| 新父任务 | `coverageReport` 必须与全部子日志 `originResults` 重算一致；有 failed/unqueried/invalid 或未覆盖组合即禁止发布 |
| 12-18 历史 donor 重算 | `expected=3540, failed=3, unqueried=0`；恢复只请求 3 个失败组合并成功；3537 个已确认组合不重查 |
| 历史 donor 兼容 | 存储报告只能被完整子证据精确解释（失败日期折叠或 `taskResults` 核对通过）；篡改计数、样本或任务结果仍拒绝 |
| 恢复失败可读 | CLI 非零退出或 `success=false` 时输出脱敏截断原因，不泄露 URL/Cookie/Token，本轮不发布 |
| 长时无新快照 | 只读 `snapshot-freshness` 审计发现超过阈值的陈旧快照并失败 |

以下 2026-12-15 及更早的生产切换、首次故障修复与历史基线段落保留为背景记录。

## 生产切换结果（2026-12-15）

| 项目 | 实测结果 |
|---|---|
| 生产 run / main 提交 | `49515403623` / `058be293c428629c8069cb4adfd8cc5484b568e4` |
| 任务链路 | 原始父任务 #967 运行约 55 分 42 秒，1 个失败组合（万州 2027-01-08，`schedule_query_failed`，已尝试 2 次）；自动恢复父任务 #998 仅补查该 1 个组合，12.6 秒完成 |
| 最终覆盖（#998） | 期望 3,480 = 成功 2,329 + 确认空集 1,151；失败 0、未查询 0 |
| 查询尝试与错误 | 复用 3,479 个已确认组合，补查 1 个；1 次查询经重试/恢复后成功，最终无失败组合 |
| 入库航班 | 21,161 条；日期 2026-12-16～2027-01-14 共 30 天 |
| 卡型分布 | 仅 2666：6,096；666+2666：15,065；仅 666：0；其他：0 |
| 准确性审计 | `accuracy fatal=0`；12 条非阻断 warning 均为 GX8967 海口→ZZH 原始三字码目的地（6 个日期，各触发 `destination_raw_airport_code` 与 `destination_unknown_airport`），与切换前 DOM 快照一致 |
| 上一版对比 | 上一版 21,108 条（最新爬取 2026-12-15T06:00:16.368Z），本轮 +53 条，日期范围一致 |
| 全流程墙钟 | GitHub job `10:09:22Z`～`11:05:57Z`，约 56 分 35 秒（对比上一轮 DOM 1 小时 9 分 40 秒，约快 19%） |
| 发布与部署 | `data` 分支 `ad68981`；Render 后端 `dep-dcghu4afngtc73edhm1g`、前端 `dep-dcghu4kipgvc73fm8pl0` 均为 `live`（提交 `058be29`） |
| 线上快照 | 后端与前端同源 `/api/flights/data-freshness` 均为 `{"crawledAt":"2026-12-15T11:05:39.715Z","total":21161}`；`/api/health` 为 `{"status":"ok"}` |
| 发布后只读回归 | `production-readonly`（`49526375104`）、`snapshot-audit`（`49526383024`）、`oauth-start`（`49526390377`）均成功 |

说明：上表任务 #998 是自动恢复根任务，其健康报告原始 `durationMs`/`throughputPairsPerMinute` 只覆盖补查阶段；本分支同时修复审计脚本，用 `effectiveDurationMs`（donor 开始到恢复结束）与 `span` 输出跨恢复轮次的真实耗时，避免把 12.6 秒补查误读为整轮速度。解析后的原始审计摘要（`crawl-health-49515403623` artifact）中 `workerTasks`（31 个日志）中位数 384,133ms、P95 681,482ms、最大 695,022ms，可用于观察单日期任务耗时。

## 首次 JSON 生产轮次故障与修复

首次生产 JSON run `49475750158`（main `985cb18`，06:01～09:12 UTC，约 3 小时 11 分）失败且未发布：

- 覆盖：期望 3,480；成功 1,917、空集 951、失败 612、未查询 0；入库 17,432 条；
- 失败原因：609 个组合两次尝试均 `schedule_query_timeout`（首波耗尽 45 秒查询预算），3 个组合 `SQLITE_BUSY` 仅尝试 1 次即失败；
- runner 上的只读 canary 显示页面加载/接口响应很慢，原 10/15/20/45 秒超时偏短，且每次查询都新建浏览器上下文并等待机场列表预加载，既慢又有加载竞态；上一版 DOM 生产快照（06:00 UTC）在失败轮次期间保持在线。

修复集中在 PR [#54](https://github.com/advence-liz/flight-crawler/pull/54)（`058be29`）：

- **查询预算**：每个查询的 120 秒 deadline 改为仅在共享门禁授予并发槽后开始计时（排队等待不再消耗预算），重启后 `schedule_query_timeout` 可重试；`SQLITE_BUSY`/`SQLITE_LOCKED` 纳入 JSON 重试白名单；
- **页面就绪与超时**：`domcontentloaded` 导航 + 在 `goto` 前挂载机场预加载监听（避免错过响应）、页面默认超时 30 秒、日期/卡片/机场交互等待 30 秒、`readSchedule` 超时 30 秒；SQLite 全局 `busyTimeout=10000`；
- **复用暖页面**：每个任务浏览器维护有界页面会话池，成功查询后回到搜索页复用同一 context/page（`goBack`），每个会话只预取一次机场目录，卡片/日期/机场选择幂等设置；失败/超时丢弃并重建会话，任务结束显式关闭页面上下文；并发日期任务浏览器互不清理对方会话；
- **慢 runner 协议调用**：生产日期任务与恢复 CLI 的 Puppeteer `protocolTimeout` 提高到 180 秒，超时类 `ProtocolError` 归类为可重试 `schedule_query_timeout`；
- **canary 探针**：按门禁槽位复用页面、在操作内计时并输出 `operationMs`，`json-canary` workflow 可在 GitHub runner 只读验证。

修复后的 runner canary（`49513933417`，提交 `4b80413`，16 查询/并发 4）：16/16 成功、失败 0、总耗时 19.3 秒，复用页查询约 1.8～5.1 秒（中位 2.27 秒）。修复前同上下文 canary 曾暴露 15/16（1 个 60 秒 protocol timeout），由此补充了 180 秒协议超时与重试归类。

## 已完成的修复与验证（阶段一：门禁护栏）

此前历史全量验证（main `0d89125`，2026-12-14）确认了 JSON 路径的数据完整性、四路并发上限和吞吐，但严格 550ms 墙钟启动间隔出现 136 次违例（132×549ms、2×548ms、1×500ms、1×423ms），因此当时未切线上。修复位于 [JSON gate](../backend/src/modules/crawler/json-query-gate.ts)：

- 启动间隔计时改用单调时钟 `performance.now()`，避免系统墙钟调整影响间隔；
- 等待改为 `waitUntil` 循环：`Math.ceil` 请求睡眠并在每次唤醒后重新核对截止时间，定时器提前 1ms 唤醒不会缩短间隔；
- 在共享启动锁内设置下一个截止时间后立即同步调用查询操作，避免放行与操作启动之间的微任务间隙拉大实际墙钟间隔。

相关测试：

| 检查 | 结果 |
|---|---|
| `jest src/modules/crawler --runInBand` | 15 suites / 353 tests 通过 |
| `npm run test:contracts` | 141/141 通过 |
| `npm run build` / `npm run lint` | 通过（CI clean-machine、isolated、native-macos 共同验证） |

## 持续准确性与稳定性审计

生产 `daily-crawl` 在关闭快照之后、覆盖门禁发布之前只读运行 `backend/scripts/audit-crawl-health.cjs`，不修改航班库：

- 核对本轮 `executionPlan.strategy` 确为 `json`（恢复任务继承同一 job env）；
- 汇总覆盖率、查询尝试/重试、错误码、整轮耗时（含恢复任务跨 donor 的 `effectiveDurationMs`/`span`）、worker 任务延迟和吞吐；
- 逐行检查航班号、起降时间、权益卡 token 与布尔标记、计划日期范围、重复行、每对 origin/date 的入库数量与爬取日志是否一致；
- 与上一版 `data` 分支快照比较航班总量与日期区间；
- 原始三字码目的地、机场表未知目的地作为非阻断 warning 记录，供准确性问题排查。

每次运行的审计摘要写入 GitHub Step Summary，并留存 `crawl-health-<run_id>` artifact 30 天。结构准确性存在 fatal 问题或策略不是 `json` 时禁止发布，线上继续保留上一版快照。

## 历史全量验证数据（修复前，仅作基线）

验证代码为 main 提交 `0d89125d543aa97c9698787670e8f26ffdb9a55e`（[PR #46](https://github.com/advence-liz/flight-crawler/pull/46)），调用正式 `initializeRefreshFlightsByDateRange`。

| 本轮指标 | 实测结果 |
|---|---:|
| 日期范围 | 2026-12-15～2027-01-13，共 30 天 |
| 初始机场数／实际验证 IATA 数 | 116／116 |
| 有航班组合／确认空集组合 | 2,336／1,144 |
| 查询尝试／成功／失败 | 3,480／3,480／0 |
| 未查询组合／成功证据异常 | 0／0 |
| 入库航班 | 20,921 条 |
| 旧航班结果复用 | **0**；仅复用机场种子，在新 SQLite 中从零查询 |
| 实际查询并发峰值 | 4 |
| 单次源查询阶段耗时中位数／P95 | 2,762ms／4,256ms |
| 正式任务开始（UTC） | 2026-12-14T02:42:10.613Z |
| 正式父任务结束（UTC） | 2026-12-14T03:26:47.472Z |
| 开始／结束墙钟时间差 | 2,676.859 秒，约 **44 分 37 秒** |

本轮数据逐行核验通过，但严格启动间隔审计失败，因此整轮历史结果为 `failed`；隔离库已关闭，未用于生产发布。与旧 DOM CI 采集阶段的 60 分 57 秒相比少约 16 分 20 秒（26.8%），但属于跨环境参照，不是同条件 CI 提速实测。
