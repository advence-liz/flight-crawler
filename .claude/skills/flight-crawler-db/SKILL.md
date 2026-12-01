---
name: flight-crawler-db
description: 随心飞 Neon/PostgreSQL 只读排障：账号、MCP 与网站额度、模型金额账本、LangGraph 对话检查点。默认只读。
---

# Neon 先确认分支、数据库和角色，再跑只读探针

默认不修改生产环境。部署、回滚、重爬、换连接串、改配额、迁移/恢复、写 SQL 等只在本次用户明确授权后执行。数据库密码、完整连接串、Token、OAuth Secret、Cookie 仅经已授权进程环境或平台密钥管理使用：不读 `.env` 来找生产凭证；不打印、不写文件、不进命令参数、不进提交和截图。查看日志只取与当前问题相关的小范围，转述时脱敏。

| 数据 | 后端连接变量 |
|---|---|
| Better Auth、网站账号、MCP Token 哈希、网站/MCP/邮件次数 | `FLIGHT_MCP_QUOTA_DATABASE_URL` |
| 全站模型预算、预留与结算 | `TRIP_AI_BUDGET_DATABASE_URL` |
| LangGraph 对话检查点 | `TRIP_CHAT_DATABASE_URL`，未配置时复用模型账本连接；使用 `trip_chat` schema |

按连接变量区分，不假设指向同一库。

1. 在 Neon Console 进入该项目，在 **Connect** 中确认目标分支、数据库和角色。日常诊断优先选只读角色；有已授权的 Console 登录时，可在 SQL Editor 选中同一分支/库后运行 `SELECT 1;`，不用复制连接串。
2. 程序需要连接时，把对应的 PostgreSQL URL 通过可信渠道注入后端进程环境（线上是 Render **后端**的 Environment），保留 Neon 提供的 TLS 参数，不关闭证书校验。没有授权的连接或与线上目标不符就停，不扫描本机凭据、不创建数据库客户端配置。修改生产连接前要确认不是新空库；Better Auth 自动建表不等于迁移了旧用户。Better Auth 初始化用会话级 advisory lock；如需改连接方式，不要把直连随意替换成事务池化连接，先在隔离分支验证迁移行为。
3. 已授权连接串注入环境后，从 `backend/` 运行下面的探针。查账本时**只**把 `TARGET_VAR` 的值换成 `TRIP_AI_BUDGET_DATABASE_URL`；只输出成功标志或错误代码，不查询业务行：

```sh
TARGET_VAR=FLIGHT_MCP_QUOTA_DATABASE_URL node <<'JS'
const { Client } = require('pg');
const key = process.env.TARGET_VAR;
const allowed = ['FLIGHT_MCP_QUOTA_DATABASE_URL', 'TRIP_AI_BUDGET_DATABASE_URL'];
if (!allowed.includes(key) || !process.env[key]) {
  console.error('Missing authorized PostgreSQL connection');
  process.exit(1);
}
(async () => {
  const db = new Client({ connectionString: process.env[key], connectionTimeoutMillis: 12000,
    statement_timeout: 5000, query_timeout: 6000 });
  try {
    await db.connect();
    await db.query('BEGIN READ ONLY');
    await db.query('SELECT 1');
    await db.query('ROLLBACK');
    console.log(`${key}: SELECT 1 OK`);
  } finally {
    await db.end().catch(() => {});
  }
})().catch(error => {
  const code = typeof error.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : 'UNKNOWN';
  console.error(`PostgreSQL check failed (${code})`);
  process.exitCode = 1;
});
JS
```

一次连接失败先区分 Neon 计算休眠、Render 后端冷启动、DNS/TLS、角色权限、连接超时和 SQL 超时。`SELECT 1` 不是业务读写验证。不能用航班 `data` 分支做 PG 的备份；没有证实可恢复的独立备份时，不声称已完成备份。参考 `backend/src/modules/route/site-auth.service.ts`、`flight-mcp-quota.ts`、`deepseek-trip-model.ts` 与 `trip-ai-budget.ts`。
