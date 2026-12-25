---
paths: "backend/src/modules/flight/**,backend/src/modules/crawler/**"
---
# 航班快照不是账号数据库

适用：修改航班归一、机场识别、权益卡过滤或爬取入库。

- 卡型按完整 token 判断，2666 不能被当成 666；入库归一机场别名时保留多机场城市的区别。源码：[flight service](../../backend/src/modules/flight/flight.service.ts)。
- 成功抓取后才替换对应旧数据，成功空集与抓取失败不同；失败保留旧数据，刷新后清理相关规划缓存。源码：[crawler service](../../backend/src/modules/crawler/crawler.service.ts)。
- 爬虫服务的运行锁只在进程内；不能据此假设多个 pod 或多个 Actions run 已互斥。发布链路的跨任务并发约束见 [daily crawl](../../.github/workflows/daily-crawl.yml)。
- 修改快照、重爬和删除旧数据属于写操作；本地查不到航班先核对日期覆盖，不以触发真实爬取作为默认诊断。
- 航班 SQLite 可从 data 分支恢复，网站账号、预算及 checkpoint 不在该快照中；替换航班库不等于备份或恢复 PostgreSQL。

## 缓存刷新的内存预算（Render 免费实例 512MB）

`CrawlerService.scheduledRefreshDestinationCache`（每小时 `:07` 触发 + 启动延迟预热共用）要按城市重建 destinations 与 transfer 缓存。全量航班约 2 万条，每个城市的中转计算要在内存里建图、收集路线；并发执行时峰值 RSS 可达 ~850MB，会被容器 OOM 静默杀掉（日志只有 `Instance ... restarted`，没有 error）。

必须保持三条不变量，任何一条被破坏都要被检查点拦住：

1. **串行**：城市循环并发度恒为 1，方法体内不得出现 `Promise.all`。
2. **共享加载**：同一日期范围的全量航班只 `queryAllFlightsInRange` 一次，通过 `preloadedFlights` 传给每个城市的 `discoverTransferDestinations`。
3. **堆上限**：`start:prod` 必须带 `--max-old-space-size`（≤ 320MB）。

改动该方法前先构建并跑 `npm --prefix backend run memory:check`（会复制 data 分支快照、用真实流程 + 生产堆上限跑一遍并断言峰值 RSS < 470MB）。这三条不变量同时由 `backend/scripts/test-config.test.cjs` 的静态契约测试和隔离回归 lane 的 `cache-sweep-memory` 步骤守护；启动预热延迟 60s 且跳过 `CRAWLER_CI_SOCKET` 上下文，与每小时刷新重叠时由 `destinationCacheRefreshRunning` 去重。

目前航班归一与爬取入库仍缺少独立行为 spec；间接 MCP/浏览器覆盖不能替代新增行为的失败测试。开发入口见 [开发技能](../skills/flight-crawler-dev/SKILL.md)，数据运维见 [数据技能](../skills/flight-crawler-data/SKILL.md)。
