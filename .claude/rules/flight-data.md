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

专项行为验证见 [JSON 协议](../../backend/src/modules/crawler/hnair-json.spec.ts)、[真实 Chrome 构造网络](../../backend/src/modules/crawler/hnair-json.browser.spec.ts) 与 [SQLite 原子替换](../../backend/src/modules/flight/flight.service.spec.ts)；间接 MCP/浏览器覆盖不能替代新增行为的失败测试。开发入口见 [开发技能](../skills/flight-crawler-dev/SKILL.md)，数据运维见 [数据技能](../skills/flight-crawler-data/SKILL.md)。
