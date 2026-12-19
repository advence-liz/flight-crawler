---
name: flight-crawler-dev
description: 随心飞新机迁移、安装启动、开发改动与模块定位。
---
# 从仓库内命令开始开发

1. 在仓库根读 [快速开始](../../../docs/QUICK_START.md)，核对 `.nvmrc` 与 package engines；用独立 worktree 保存代码修改。已有未提交工作先按任务隔离，别覆盖或裸用 stash pop。
2. 运行下面的安装与体检。bootstrap 使用 lockfile 安装前后端，不需要全局 Nest、Vite、PostgreSQL 或个人 skill；浏览器缓存只在 `.local/`。Linux 系统库准备见快速开始；研发/回归可用 `FLIGHT_TEST_BROWSER=headless-shell` 选择同版本轻量无头浏览器，默认仍为完整 Chrome。

```bash
npm run bootstrap
npm run doctor
```

3. 用安全入口启动。默认仅绑定 loopback，忽略 dotenv，清洗继承凭证；复制航班快照到本地运行目录，关闭爬虫、网站登录、MCP、模型和遥测。不要为了本地打开页面启用生产连接。

```bash
npm run dev
# worktree 并行开发：前后端仍经同源代理
npm run dev -- --backend-port 3001 --frontend-port 5174
```

4. 按改动读取 [route 约束](../../rules/route-domain.md) 或 [航班数据约束](../../rules/flight-data.md)。复现根因，先加失败测试，再改实现；不要用 mock 通过代替真实集成验证。
5. 日常先用 `npm run test:affected -- --dry-run` 查看受影响测试，再通过 [测试技能](../flight-crawler-test/SKILL.md) 选择专项测试并跑完整隔离链路。UI 修改要浏览器操作成功路径及错误路径；交付报告实际命令和结果，未执行的部分明确标注。
6. 日常项目知识只维护仓库内来源：可执行检查放脚本/CI，工作流放 skill，领域约束放路径规则，常驻入口只保留路由。新增依赖、命令或 skill 时同步 lockfile、doctor 和干净环境门禁；修改上下文或升级 CLI 时按测试技能重跑实际加载验收。

## 新电脑不需要复制旧机器状态

不要迁移 node_modules、`.local/`、日志、dotenv、浏览器 profile、全局 memory 或临时 PostgreSQL。Git 历史与平台数据留在其权威系统；有生产任务时再按 [部署指南](../../../docs/DEPLOYMENT.md) 重新授权。

没有授权也能完成基础开发及隔离回归；真实 OAuth、生产 MCP 和付费模型验收是独立权限层，不得通过移植个人 Cookie 来补齐。
