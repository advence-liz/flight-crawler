# JSON 爬虫验收与生产切换状态

截至 **2026-12-15**：550ms 启动间隔护栏已改用单调时钟并复核提前唤醒；用户已明确授权线上切换到 JSON 方案。生产 `daily-crawl` 已在共享 job env 中设置 `CRAWLER_STRATEGY: json`，后端主任务与恢复 CLI 会一致继承。**修复后的生产全量 JSON 轮次尚未完成，待下一次 daily-crawl 运行后回填实测证据。**

## 已完成的修复与验证

历史全量验证（main `0d89125`，2026-12-14）确认了 JSON 路径的数据完整性、四路并发上限和吞吐，但严格 550ms 墙钟启动间隔出现 136 次违例（132×549ms、2×548ms、1×500ms、1×423ms），因此当时未切线上。该轮原始证据仍保留在本地隔离目录，不把旧代码的全量结果当作修复后的证据。

根因修复位于 [JSON gate](../backend/src/modules/crawler/json-query-gate.ts)：

- 启动间隔计时改用单调时钟 `performance.now()`，避免系统墙钟调整影响间隔；
- 等待改为 `waitUntil` 循环：`Math.ceil` 请求睡眠并在每次唤醒后重新核对截止时间，定时器提前 1ms 唤醒不会缩短间隔；
- 在共享启动锁内设置下一个截止时间后立即同步调用查询操作，避免放行与操作启动之间的微任务间隙拉大实际墙钟间隔。

测试与静态检查：

| 检查 | 结果 |
|---|---|
| `json-query-gate.spec.ts`（含新增可控时钟/提前唤醒/四路竞争/墙钟回跳用例） | 13/13 通过 |
| `jest src/modules/crawler --runInBand` | 14 suites / 347 tests 通过 |
| `npm run test:contracts`（含 workflow 共享 env JSON 契约） | 126/126 通过 |
| `npm run lint` 与修改文件 ESLint | 通过 |

## 生产切换与持续跟进

- `.github/workflows/daily-crawl.yml` 的 `crawl-and-publish` job env 新增 `CRAWLER_STRATEGY: json`，正常爬取与恢复路径使用同一策略；
- `scripts/project.test.cjs` 新增契约测试，防止生产 workflow 意外丢失 JSON 配置；
- 下一次生产 JSON 全量爬取将核对：3,480 组合覆盖（0 failed/unqueried）、耗时与查询尝试、data 分支发布与 Render 服务快照一致、入库航班行完整性与卡型/日期分布；
- 持续观察后续 daily-crawl 的覆盖率、错误/重试、耗时和数据准确性，并在 `snapshot-audit`、`production-readonly` 等只读回归中复核线上快照。

## 持续准确性与稳定性审计

生产 `daily-crawl` 在关闭快照之后、覆盖门禁发布之前只读运行 `backend/scripts/audit-crawl-health.cjs`，不修改航班库：

- 核对本轮 `executionPlan.strategy` 确为 `json`（恢复任务继承同一 job env）；
- 汇总覆盖率、查询尝试/重试、错误码、整轮耗时、worker 任务延迟和吞吐；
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
