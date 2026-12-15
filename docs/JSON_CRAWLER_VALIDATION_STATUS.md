# JSON 爬虫验收与生产切换状态

截至 **2026-12-15**：线上 `daily-crawl` 已切换到 JSON 策略并完成生产全量验证；修复后的生产 run `49515403623`（main `058be29`）通过覆盖门禁与健康审计并发布 `data` 分支 `ad68981`，线上后端与前端快照均已更新。首次 JSON 生产轮次（run `49475750158`）在 GitHub runner 上因超时与 SQLite 并发写失败，相关修复已合并并通过 canary 与全量复验。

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
