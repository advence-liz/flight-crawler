---
name: flight-crawler-ai-logs
description: 随心飞行程助手日志与 LLM 运维：查 Langfuse Japan Trace/Sessions、模型耗时和 token、工具结果、提示词版本；诊断模型额度和上报。默认只读。
---

# 行程助手：查链路用 Langfuse，查服务用 Render，核对金额用 Neon

先确定线上还是本地，以及问题发生的时间和时区。优先查对应数据源的小时间窗口。不要为验证观测而重放真实用户输入、修改设置或触发付费调用。

| 要回答的问题 | 权威来源 | 存储内容和边界 |
|---|---|---|
| 模型是否调用、搜索是否执行、耗时和 token | Langfuse Japan 的项目 Tracing | `trip-chat` 根节点、`model-attempt` generation、实际执行搜索时的 `search_round_trips` tool。观测开启时记录脱敏后的对话上下文、模型文本与工具调用、实际搜索条件及最多五个目的地名称，保留耗时、错误阶段、token 与实际 prompt 版本。认证信息、账号资料和异常原文不采集；规则脱敏可能遗漏，不把诊断内容视为已匿名化数据。 |
| 一轮命中了几个方案、没结果是因为什么、同段对话多轮怎么关联 | Langfuse Trace 的 Output / Sessions | 新诊断字段仅在对应版本部署后的新请求可见；查询前核对 Render 实际提交和请求时间。旧 Trace 不会补原文或归组。 |
| 服务启动、请求状态码、数据库或导出故障 | Render `flight-crawler` 后端日志与部署记录 | 服务日志、请求和部署状态，不是完整对话记录；部分在鉴权、用户额度或会话加载阶段被拦的请求还没进入助手，因此不一定有 `trip-chat`。 |
| 为什么刷新后没历史 | 网站对话恢复接口；存储为 LangGraph 的 PostgreSQL `trip_chat` schema | 使用 `TRIP_CHAT_DATABASE_URL`，未配置则回落到 `TRIP_AI_BUDGET_DATABASE_URL`。检查点保存完成轮次（显示最近 20 轮）和最近成功执行的查询条件；不同于 Better Auth 登录会话或 Langfuse Sessions。优先用授权测试账号回读，不直接查真实用户对话。 |
| 今日金额、全站上限和预留 | 管理员「AI 设置 → 全站每日模型预算」；Neon 账本 `TRIP_AI_BUDGET_DATABASE_URL` | `trip_ai_settings` 存覆盖金额，`trip_ai_days` 存每天计入金额，`trip_ai_attempts` 存尝试和结算状态。按北京时间切日；计入金额含预留，和估算费用不同。Langfuse token 或成本展示不是扣费依据。 |

## 维护：凭证在 Render，日常开关在网站

- DeepSeek：生产走官方 `https://api.deepseek.com` 和 `deepseek-flash`，并使用持久金额账本。`DEEPSEEK_API_KEY` 经 Render 后端 Environment 管理；部署配置名见 [`backend/.env.example`](../../../backend/.env.example)。`GET /api/routes/ai-trip/status` 只查可用性，不调用模型。站内开关、普通账号每日次数和全站金额走管理员「AI 设置」。游客体验复用同一开关和全站预算，按设备每天 20 次、网络每天 60 次匿名限流，成本明细在按用户统计中标记为游客。
- Langfuse：在 Japan 项目 Settings → API Keys 轮换密钥，经 Render 后端 Environment 注入 `LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY` 和 `LANGFUSE_BASE_URL=https://jp.cloud.langfuse.com`。部署后在「AI 设置」启用观测；只看到「后端已配置密钥」不代表上报成功，要回读一条已授权的测试 Trace。上线对话诊断前核对云端项目访问权限和数据保留期限；应用不替 Langfuse 自动清理数据，不承诺未实际配置的保留天数。
- Prompt：仅管理网站助手的 `trip-chat-system`，选 Text 类型并用 `production` 标签，保留 `{{beijing_date}}` 和 `{{previous_criteria}}`。远端关闭或回退时使用内置模板；独立意图解析器不受该开关控制。轮换密钥、修改生产设置、发布 prompt 或发起付费测试需另行明确授权。

## 查一轮：从根节点结论到子节点耗时

1. 打开 [Langfuse Japan](https://jp.cloud.langfuse.com) 的正确项目，进入 **Tracing**，选 `production` 和报障时间窗口，找 `trip-chat`。优先用 Trace ID 精确定位，不要把未授权的账号资料作为过滤条件。
2. 在 **Trace** 中打开根节点：**Input** 的 `messages`、`previous` 用于对照用户表达与上一轮条件；**Output** 包含 `reply`、`proposedCriteria`、仅服务端明确拦截时记录的 `clarificationReason`，以及 `outcome`、`modelAttempts`、适用的 `coverage`（`full` / `partial` / `none`）、`resultCount`（目的地方案数，不是所有航班数）、`promptSource`（`builtin` / `remote` / `fallback`）、`promptVersion` 和 `failureStage`。模型节点可看脱敏输入、文本和工具参数；工具节点的 Input 是真正执行的条件，可和 proposedCriteria 对比默认日期。内容有长度上限，识别为疑似姓名或详细地址时整段省略。
3. `matches` / `no_matches` / `outside_coverage` 区分命中、无命中和没覆盖；`assistant_reply` 只表示文字答复，不能断言一定是追问；`invalid_criteria` 表示查询条件未通过服务校验；`failed` 看失败阶段。`modelAttempts=0` 不等于服务没收到请求。展开模型和工具子节点核对各段耗时、token 和错误状态，不用总耗时猜瓶颈。
4. 没有 Trace 时，先核对正确环境、时间窗、Render 上线版本和「AI 设置」的链路观测状态，再查 Render。只有根节点也不代表一定调用了模型，只有模型节点也不代表执行了搜索。

## 查多轮：Sessions 按对话归组，不按账号归组

诊断版本上线后，在 **Sessions** 找相同随机会话 ID，或从 Trace 的 **Session** 入口进入；按轮次看同一对话的各条 Trace。ID 由服务端生成并随 LangGraph 检查点保存；刷新、切实例保持不变，「新对话」后下次发送才生成新 ID。它不是网站认证会话 ID、账号 ID 或 LangGraph 的账号派生 thread ID。旧 Trace、旧 `/chat` 兼容入口不会补归组；刷新回读不会新增模型调用或生成一轮 Trace。

## CLI：只读、小窗口、按请求缩小范围

用官方 `@langfuse/cli`。凭证仅经授权进程环境注入；CLI 查询可使用有读取权限的项目密钥。选 Japan host，不回显、不读取生产 `.env`，不把密钥写在命令参数里。没有凭证就使用控制台，不声称已回读。

在终端先替换并设置 `FROM_UTC`、`TO_UTC` 为该次查询的 ISO 8601 时间窗，然后运行（需要已注入 Langfuse 项目凭证）：

```sh
npx @langfuse/cli --host https://jp.cloud.langfuse.com api observations list \
  --environment production --name trip-chat --limit 20 \
  --from-start-time "$FROM_UTC" --to-start-time "$TO_UTC" \
  --fields basic,io,metadata,metrics --json
```

查子节点时，把 `--name trip-chat` 换成 `--trace-id "$TRACE_ID"`，并按需加字段组 `model,usage,prompt`。查会话时保留 `--name trip-chat` 并加 `--session-id "$SESSION_ID"`。遇到分页或 CLI 版本差异，先看 `npx @langfuse/cli api observations list --help`；必要时用 `--cursor`，不要无界扫全项目。

```sh
render logs --resources srv-d6t91fua2pns738l8iqg \
  --start "$FROM_UTC" --end "$TO_UTC" --level error --limit 20 -o text
```

按需去掉 `--level error` 查看同时间窗口的其他日志，或用 `--path /api/routes/ai-trip/conversation` 查该路径的请求；不要把过滤后没有日志当成没发请求。转述时只保留时间、状态、阶段、数量和必要的脱敏标识。

代码对照：`backend/src/modules/route/trip-telemetry.ts`、`trip-agent.service.ts`、`trip-conversation.service.ts`、`trip-ai-ledger.ts`。发布与 Neon 只读探针分别见 `/flight-crawler-release`、`/flight-crawler-db`。
