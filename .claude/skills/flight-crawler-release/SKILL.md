---
name: flight-crawler-release
description: 随心飞 Render 部署、回滚和发布核验：确认 GitHub 主分支、前后端目标提交、服务日志、同源 rewrite 和 OAuth 回调。默认只读。
---

# Render 查对应服务；`live` 后还要从公开网址回读

默认不修改生产环境。部署、回滚、重爬、换连接串、改配额、迁移/恢复、写 SQL 等只在本次用户明确授权后执行。数据库密码、完整连接串、Token、OAuth Secret、Cookie 仅经已授权进程环境或平台密钥管理使用：不读 `.env` 来找生产凭证；不打印、不写文件、不进命令参数、不进提交和截图。查看日志只取与当前问题相关的小范围，转述时脱敏。

| 服务 | ID | 浏览器地址 |
|---|---|---|
| `flight-crawler-frontend`（静态站） | `srv-d6t9dunpm1nc739e4dr0` | `https://flight-crawler-frontend.onrender.com` |
| `flight-crawler`（Nest 后端） | `srv-d6t91fua2pns738l8iqg` | `https://flight-crawler.onrender.com` |

```sh
render whoami
render deploys list srv-d6t9dunpm1nc739e4dr0 -o json | jq -r '.[0:3][] | [.commit.id,.status,.trigger] | @tsv'
render deploys list srv-d6t91fua2pns738l8iqg -o json | jq -r '.[0:3][] | [.commit.id,.status,.trigger] | @tsv'
render logs --resources srv-d6t91fua2pns738l8iqg --level error --limit 20 -o text
```

- **发布**：确认个人仓库 `advence-liz/flight-crawler`、目标 `main` 和当前线上 SHA；两项 Render 服务均关联 `main` 并开启自动部署，但要分别查实际触发的部署，不假设两项都需要重建。在独立 worktree 验证构建与受影响的 smoke，只提交本轮文件，先确认远端基线，按已有发布方式推送，不 force push。推后确认目标 SHA 已在 `main`；走 PR 时依全局检查是否有合并后孤悬提交。不要同时手动发起一轮重复部署；仅在明确授权的重部署/回滚中，确认服务和 SHA 后使用 `render deploys create <service-id> --commit <sha> --wait`。回滚代码不等于恢复旧 SQLite（构建仍取当前 `data`）或恢复 Neon。
- **登录链路**：前端 Render 的 `/api/*` 要 **Rewrite** 到 `https://flight-crawler.onrender.com/api/*`，放在 SPA 回退 `/*` → `/index.html` 前；不是重定向。GitHub 回调使用公开前端域的 `/api/auth/callback/github`。排查时先比较前端同源 `/api/account/status` 和后端同路径有没有返回 JSON；`200` 加 HTML 不是正常响应，也不代表 OAuth 已跑通。不要为了调试顺手开启其他登录方式。
- **线上核验**：部署记录显示 `live` 且 SHA 正确后，用正常公开 URL 打开变更页面（`/#/account`、`/#/guide?section=mcp` 等）。前端暂时还是旧内容时，比较普通请求和带发布标记查询参数的 HTML bundle，再回到正常 URL 验证；不要仅凭控制台状态宣布上线。`/api/flights/data-freshness` 查快照时间；`/api/routes/ai-trip/status` 只查开关、不调用模型；裸 `POST /api/mcp` 在线上启用时需要 Token，`401` 只能证明鉴权生效，不能证明客户端已连通。实际 OAuth、持 Token 查航班或模型调用都要单独标注验证范围。
