# 随心飞航班查询与行程助手

项目可以在不提供生产凭证的情况下开发和运行隔离回归。新电脑从下面的安装入口开始；业务约束和运维方法随仓库版本管理，不依赖个人全局配置。

| 目标 | 仓库内入口 |
|---|---|
| 新电脑安装与本地开发 | [快速开始](docs/QUICK_START.md) |
| 开发、测试与 AI 修改流程 | [项目技能路由](CLAUDE.md) |
| 助手短期记忆、长期历史与会话压缩 | [记忆架构图文讲解（HTML，下载后用浏览器打开）](docs/TRIP_MEMORY_ARCHITECTURE.html) |
| 重新授权平台与生产运维 | [部署与运维](docs/DEPLOYMENT.md) |

## 无凭证也能完成开发和验收

支持 macOS 与 Linux；Windows 使用 WSL2。安装 Git、Node.js 24 与 npm 11；版本约束由 `.nvmrc`、package engines 和 `.npmrc` 检查。完整测试的默认数据库由本机 Docker Engine 提供，不需安装全局 PostgreSQL。

从仓库根执行：

```bash
nvm install
nvm use
npm run bootstrap
npm run doctor
npm run dev
```

打开 `http://127.0.0.1:8899`；后端为 `http://127.0.0.1:3000`。安装只使用 lockfile，不创建 dotenv 或凭证文件；安全开发入口忽略已有 dotenv、清洗继承环境、关闭真实爬虫/登录/MCP/付费模型，并使用 `.local/` 内的航班副本。

## 开发修改由自动回归验证

```bash
npm run test:local
npm run test:affected -- --dry-run
npm run test:affected
npm run test:contracts
npm run lint
npm run test:startup
npm test
```

无 Chrome/PostgreSQL 时可先用 `npm run test:local` 跑契约和后端非浏览器单测；它不替代完整回归。研发和回归也可选择轻量的 `chrome-headless-shell`：设置 `FLIGHT_TEST_BROWSER=headless-shell` 后执行 `npm run bootstrap`、`npm run doctor`、`npm test`，默认仍为完整 Chrome，`PUPPETEER_EXECUTABLE_PATH` 优先级最高，详见 [快速开始](docs/QUICK_START.md)。日常再用 `test:affected` 按改动选择测试（支持 `--base origin/main`、`--unit-only`、`--e2e-only`、`--no-checks`）。完整链路包含契约、双端构建、PostgreSQL 集成和 16 套浏览器 suite，在安全隔离下并行执行（高核机器自动流水线重叠，低核保持分阶段）；数据库缺失、跳过或超时不是通过。根目录 lint 检查开发工具，业务代码另运行受影响文件 lint。全新 Linux 容器验收与故障处理见 [快速开始](docs/QUICK_START.md)。

## 生产数据与本地运行互相隔离

| 边界 | 实际实现 |
|---|---|
| 航班快照、机场与查询 | SQLite；线上爬虫通过 data 分支发布，Render 构建取快照 |
| 网站账号、MCP 凭据、次数 | Neon PostgreSQL；不是航班 SQLite |
| 自然语言行程 | LangChain + 托管 DeepSeek；服务端工具查真实快照 |
| 多轮对话 | PostgreSQL 三层：LangGraph checkpoint 保存短期窗口与摘要，独立业务表保存完整历史，LangGraph Store 保存显式授权的跨会话旅行偏好；与 OAuth 登录会话不同 |
| 金额与观测 | PostgreSQL 金额账本；Langfuse Japan 仅存白名单诊断摘要 |
| 前端 | React、Vite、Ant Design、Vercel AI SDK；同源 `/api` |

生产站点：[随心飞](https://flight-crawler-frontend.onrender.com)。默认开发和测试不会访问它；真实 OAuth、生产 MCP 与付费效果测试需要单独授权，不要求迁移个人 Cookie 或 Token。

<details>
<summary>历史研究与功能资料</summary>

[数据刷新链路](docs/DATA_REFRESH.md) · [爬虫研究](docs/CRAWLER_ANALYSIS.md) · [原始需求](docs/REQUIREMENTS.md)

历史资料用于理解设计背景；当前安装、权限与发布方法以本页链接的快速开始、项目技能和源码为准。
</details>

仅供个人学习和使用。真实爬取前核对目标站点规则及授权，控制频率，不因本地数据过期自动触发爬取。
