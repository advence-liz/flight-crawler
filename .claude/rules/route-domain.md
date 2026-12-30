---
paths: "backend/src/modules/route/**,backend/auth/**,frontend/src/pages/Trip*.tsx,frontend/src/pages/Account*.tsx"
---
# 账号、搜索和金额属于不同边界

适用：修改行程助手、会话、身份认证、额度、预算或 AI 观测。

- 正式助手通过校验后的航班工具生成结果；保留硬条件、安全默认日期和日历规则。模糊条件可披露默认值，但不得暗中放宽明确约束。源码：[trip agent](../../backend/src/modules/route/trip-agent.service.ts)。
- 会话按账号隔离，已完成轮次持久化到 LangGraph checkpoint；保留消息去重先于额度消耗、跨实例互斥、超时与取消。内存存储不是生产回退。源码：[conversation](../../backend/src/modules/route/trip-conversation.service.ts)。
- 网站写入验证真实会话和同源；管理员取已验证邮箱。MCP 是独立 Bearer 通道，不接受浏览器 Origin，不增加应用登录旁路。额度存储不可用时拒绝访问。源码：[site auth](../../backend/src/modules/route/site-auth.service.ts)、[MCP controller](../../backend/src/modules/route/flight-mcp.controller.ts)。
- 模型每次 HTTP 尝试先原子预留预算，SDK 自动重试关闭；usage 不明与失败不得视为免费。整数金额及北京时间日界由账本定义，不用遥测金额代替。源码：[model](../../backend/src/modules/route/deepseek-trip-model.ts)、[ledger](../../backend/src/modules/route/trip-ai-ledger.ts)。
- Langfuse 观测开启时可记录脱敏后的对话、工具条件和精简结果；先在属性写入前脱敏，再经 SDK mask 复核，不采集认证信息、账号资料或错误原文。规则脱敏不是匿名化保证，疑似姓名或详细地址的文本应省略；云端访问权限与保留期单独管理。随机会话标识不是账号 ID。源码：[telemetry](../../backend/src/modules/route/trip-telemetry.ts)、[脱敏边界](../../backend/src/modules/route/trip-diagnostics.ts)。
- 实验规则图不调用模型；规则和 AI 排名使用同批候选，AI 重试不重跑规则图，不写正式对话。源码：[trip lab](../../backend/src/modules/route/trip-lab.ts)。

- 游客体验仅面向未登录问答：复用 `SITE_AUTH_ENABLED/SECRET/ORIGIN` 签发 HttpOnly 签名匿名 Cookie，使用网络地址 HMAC 做每日设备 20 次/网络 60 次原子限流和单实例并发 1；不读不写长期个人偏好，不开放会话管理、删除或历史列表恢复接口（仅可按同一签名 Cookie 读取当前请求的 journal 流恢复），仍经过正式会话去重、全站金额预算与账本归因。关闭全站 `chat` 开关或全站预算为 0 会同时停止游客调用。源码：[guest boundary](../../backend/src/modules/route/trip-guest.ts)、[controller](../../backend/src/modules/route/ai-trip.controller.ts)、[quota](../../backend/src/modules/route/flight-mcp-quota.ts)。

测试选择和真实效果验收走 [测试技能](../skills/flight-crawler-test/SKILL.md) 与 [AI 开发技能](../skills/flight-crawler-ai-dev/SKILL.md)。
