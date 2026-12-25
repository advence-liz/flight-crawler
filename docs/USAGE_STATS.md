# 功能使用统计与城市热度（top-N 预热预案）

记录各功能维度的使用次数，为两类决策提供数据：

1. **城市 top-N 预热**：城市热度排名（用户从哪些城市发起搜索），未来把缓存预热从「全量 ~118 城」收敛到「热门 top-N + 长尾按需」。
2. **产品使用观测**：AI 对话、MCP、路线规划等维度的轻量计数（不含金额/明细，那些走 Langfuse 与账本）。

## 维度与埋点

统一表 `feature_usage`（PostgreSQL，`FLIGHT_MCP_QUOTA_DATABASE_URL`），主键 `(dimension, key)`，`count` 累计、`last_seen_at` 最近一次。

| dimension | key | 埋点位置 |
|---|---|---|
| `city_search` | 归一化后的出发城市 | `GET /api/flights/destinations`、`POST /api/routes/discover-transfer` |
| `route_plan` | 归一化后的出发城市 | `POST /api/routes/plan`、`/round-trip`、`/explore` |
| `ai_chat` | 入口：`conversation` / `guest` / `chat` / `lab` | `POST /api/routes/ai-trip/*`（对话/流式/游客/实验室） |
| `mcp` | 工具名：`search_flights` / `find_round_trips` | `POST /api/mcp` 的 `tools/call` |

城市维度用 `FlightService.resolveCity(origin)` 把机场名（如「北京首都」）归一成城市名（「北京」），避免同一城市的计数被机场名分裂。

读取端点：`GET /api/usage`（`AdminGuard`），返回按 `(dimension, count DESC)` 排序的行。

## 为什么存 PostgreSQL 而不是 SQLite

Render 免费实例磁盘临时，每次部署/唤醒 `flight-crawler.db` 都重新拉取快照，SQLite 计数会清零；top-N 排名需要跨部署保留的历史热度，必须持久化。复用现有 Neon（`FLIGHT_MCP_QUOTA_DATABASE_URL`），不新增项目。

## 免费额度友好（Neon 免费套餐）

- **行数有界**：`key` 低基数（城市 ≤ ~200、AI 入口 ≤ 4、MCP 工具 ≤ 2），且 `record` 截断 `key` 到 64 字符，无需保留期清理。
- **连接有界**：懒加载连接池 `max=1`、短超时（3s 连接 / 1.5s 语句 / 2s 查询），`pending` 上限 8，连接风暴时直接丢弃。
- **尽力而为**：`record` 永不抛错、不重试，未配置连接串或任何存储失败都静默跳过，绝不阻断用户请求。

## 与既有统计的关系（避免重复）

- AI 的**金额/明细**：`trip_ai_budget` / `trip_ai_ledger` + Langfuse Trace（`/api/routes/ai-trip/usage`、`/costs`）。
- AI 的**每日额度**：`flight_site_daily_chat` / `flight_site_guest_daily_chat`（限流用）。
- MCP 的**每日/每用户额度**：`flight_mcp_daily_quota` / `flight_mcp_user_daily_usage`。
- 页面 PV/UV：`AnalyticsModule`（`analytics_pageviews`，独立开关 `ANALYTICS_ENABLED`）。

`feature_usage` 是这些之上的**跨维度累计计数**（用于排名/观测），与上述每日限流表互补，不替代。

## top-N 预热预案（城市扩张时启用）

现状全量预热够用（~118 城、~9s、峰值 RSS ~395MB，见 `fix/cache-sweep-memory` 分支）。城市数量翻倍后，预热时间与缓存体积线性增长（内存峰值因串行+共享加载不随城市数增长）。届时按以下步骤收敛：

1. 用 `feature_usage` 中 `city_search` + `route_plan` 两个维度的 `count` 求和得到城市热度。
2. 预热只跑 top-N（如 30~50，与 `memory:check` 默认 30 城对齐），长尾城市退回**按需单城计算**（本身串行、低内存、安全），配较短 TTL 兜底。
3. 注意：`resolveCity` 已把机场名归一到城市名，热度排名可直接按城市聚合。

实施前提是 `feature_usage` 已积累一段时间的热度数据；当前先只做计数埋点，不改预热策略。
