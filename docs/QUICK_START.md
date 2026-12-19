# 新电脑从零运行

只需仓库与本地开发依赖即可启动和验收；不复制旧电脑的 node_modules、dotenv、浏览器登录态、临时数据库或个人 skill。

| 阶段 | 执行入口 | 成功证据 |
|---|---|---|
| 安装 | `npm run bootstrap` | lockfile 安装成功，测试浏览器可用 |
| 自检 | `npm run doctor` | 原生 SQLite、浏览器、技能元数据、内部链接和 Git 跟踪检查通过 |
| 启动 | `npm run dev` | 前后端就绪，loopback 地址可访问 |
| 验收 | `npm run test:startup`、`npm test` | 真浏览器、同源 API、集成与隔离回归通过 |

## 安装依赖后，不需要生产配置就能启动

支持 macOS 与 Linux；Windows 使用 WSL2。先安装 Git、Node.js 24、npm 11，以及用于完整回归的本地 Docker Engine/Desktop。Node 可用 nvm 按仓库版本安装；没有 nvm 时安装符合 package engines 的 Node 即可。无需全局 Nest、Vite、Render CLI 或 PostgreSQL。

Linux 原生运行还需 Chrome 所需系统库与 SQLite 的编译后备工具，依赖列表见 [Dockerfile](../scripts/clean-room.Dockerfile)。Ubuntu 24.04 等启用 AppArmor 限制的环境，下载版 Chrome 即使依赖齐全也可能无法创建沙箱；原生运行应安装能正常启用沙箱的系统 Chrome/Chromium，并用 `PUPPETEER_EXECUTABLE_PATH` 指定其绝对路径，或直接使用下节容器入口。Linux ARM64 无对应 Chrome 下载包时也需使用发行版 Chromium。bootstrap 不自动运行 sudo，原生浏览器不通过 `--no-sandbox` 绕过限制。

```bash
git clone https://github.com/advence-liz/flight-crawler.git
cd flight-crawler
nvm install
nvm use
npm run bootstrap
npm run doctor
npm run dev
```

若已有可执行 Chrome/Chromium，可在上述 bootstrap、doctor、测试进程中设置绝对路径 `PUPPETEER_EXECUTABLE_PATH`（该变量也可指向经 `npm run doctor` 验证能启动的 `chrome-headless-shell`）；不设置时 bootstrap 按 Puppeteer lockfile 对应版本下载到 `.local/browsers`，供隔离测试使用，不用于日常浏览或真实账号登录。较旧 macOS 可能因系统库缺少新版 Chrome 所需符号而启动失败（例如 dyld 找不到 VideoToolbox 符号）；此时不要跳过浏览器 suite，改用本机兼容的 Chrome/Chromium 或 `chrome-headless-shell`，并先用 `npm run doctor` 验证启动，再运行完整回归。

研发和回归可选择轻量的 `chrome-headless-shell`（仍使用现有 `PUPPETEER_EXECUTABLE_PATH` 与 `npm run doctor` 验证，不改变生产爬取配置）：

```bash
export FLIGHT_TEST_BROWSER=headless-shell
npm run bootstrap
npm run doctor
npm test
```

未设置时默认仍为完整 Chrome；`PUPPETEER_EXECUTABLE_PATH` 优先级最高。取消环境变量即可切回完整 Chrome；headless shell 仅用于无头开发/回归，不支持有头调试或真实账号登录场景。

默认页面 `http://127.0.0.1:8899`，后端 `http://127.0.0.1:3000`。Ctrl+C 会清理本次前后端进程。日志与数据库副本在 `.local/dev/`；首次使用复制仓库航班快照，之后保留本地修改。需要不同端口：

```bash
npm run dev -- --backend-port 3001 --frontend-port 5174
```

只需临时验证、不保留本地修改时使用 `npm run dev -- --temporary`；它使用独立快照，退出后自动删除，启动回归也走这条路径，不接触 `.local/dev/`。

安全入口不读取 dotenv，并在启动服务器子进程前清除继承的生产连接、模型密钥和 Node 注入参数；登录、MCP、爬虫、模型和遥测均关闭。它不是 shell/npm/Node 自身的安全沙箱：`NODE_OPTIONS` 的 preload 会在入口代码执行前加载，运行命令前应在可信 shell 中清除不受信任的 Node/npm 配置。需要关闭功能的行为测试用隔离 suite，不要把个人生产凭证接到本地来换取“测试通过”。

## 干净容器是迁移验收，而非生产镜像

以下命令只需要本地 Docker；不传任何环境变量、凭证或宿主 HOME，不挂载目录。容器重新安装 npm 依赖，在容器内启动 loopback PostgreSQL 和 Chromium，然后运行契约、自检、lint、真实启动与完整隔离回归。

```bash
docker build --no-cache -f scripts/clean-room.Dockerfile -t flight-crawler-clean .
docker run --rm --init --shm-size=1g flight-crawler-clean
```

Dockerfile 使用非 root 用户。Chromium 的 no-sandbox 包装器仅存在于此无凭证验收容器，避免宿主内核沙箱限制；它不是产品浏览器配置，也不是生产部署方案。源码上下文由 `.dockerignore` 排除 dotenv、个人 agent 状态、node_modules 和构建产物。安装阶段需要访问公共 npm、浏览器或系统包源；断网并非验收前提。

## 完整回归自己管理测试数据库

```bash
npm run test:local
npm run test:affected -- --dry-run
npm run test:affected
npm run test:contracts
npm run lint
npm run test:startup
npm test
```

`npm run test:local` 是不依赖 Chrome 或 PostgreSQL 的本地快速入口：并行运行仓库契约测试和后端非浏览器、非 PostgreSQL 单测（`backend/jest.local.config.js` 排除 `.browser.spec.ts` 与共享数据库 spec），只用于编辑阶段的快速反馈；输出会明确提示浏览器、数据库和启动 smoke 均未运行，不能当作完整回归通过，交付前仍须运行 `npm test`。

`npm run test:affected` 默认根据 `git diff HEAD`（含未跟踪文件）选择直接变更测试、Jest 相关单测、fixture 引用、模块对应的浏览器套件和契约检查；分支相对主干的改动用 `--base origin/main`。支持 `--unit-only`、`--e2e-only`、`--no-checks` 和 `--dry-run`；无法映射的应用源码会保守回退全量浏览器套件并打印提示。E2E 前按需构建，必要时同样启动临时 PostgreSQL；它只用于快速反馈，交付前仍运行 `npm test`。

`npm test` 并行运行契约/构建、后端 unit/PostgreSQL 测试和浏览器 suite，并在 8 核及以上默认启用流水线重叠（`FLIGHT_TEST_PIPELINE=0/1` 可开关），让不访问数据库的浏览器 suite 与后端测试并行、数据库 suite 等 PostgreSQL 测试结束后运行。用 `FLIGHT_UNIT_WORKERS`、`FLIGHT_E2E_WORKERS` 限制工作池（默认按 CPU 数取有限并发）。测试会创建不挂载数据卷的临时 PostgreSQL 16 容器，只发布到 127.0.0.1，结束后删除。测试账号使用仅容器内有效的 trust 认证，不是生产账号。已有专用测试库时，可通过进程环境注入 `TEST_TRIP_AI_DATABASE_URL`；只接受 127.0.0.1 上名为 `flight_regression_test`、不带 options 的库。不要指向个人或共享业务库。

详见 [测试技能](../.claude/skills/flight-crawler-test/SKILL.md)。新 smoke 要注册覆盖清单，模块修改先加失败测试；日常启动成功不能替代数据库集成、OAuth 回调和会话回归。

## 上下文加载验收不调用外部模型

项目指令、Rules、Skills 或 CLI 版本变更时，从仓库根运行下面的独立验收。CLI 版本以根 package 的 `config.contextCliVersion` 为准，无需全局安装或登录：

```bash
version="$(node -p "require('./package.json').config.contextCliVersion")"
npm exec --yes --package="@anthropic-ai/claude-code@$version" -- npm run test:context
```

安装 CLI 需要公共 npm 网络；验收本身使用临时 HOME、一次性配置和 loopback 协议桩，无真实凭证，不调用外部模型、不写用户配置。它验证真实 CLI 的入口加载、6 类匹配路径与不匹配负例、技能发现与正文按需加载，以及受测只读工具集拒绝 shell 写入。协议桩预设 Read/Skill 动作，因此不证明模型会主动选对技能，也不证明其他会话拥有相同权限；自然语言任务效果是另行授权的验收。

CI 的 `isolated` job 包含此项；干净容器入口不安装 Agent CLI。跨项目改造和持续维护方法见 [可复用维护技能](../.claude/skills/project-self-maintenance/SKILL.md)。

## 合并门禁的策略保存在仓库，生效状态在 GitHub

[门禁配置](../.github/branch-protection.json) 要求 `isolated`、`clean-machine`、`native-macos` 三项 GitHub Actions 检查在最新基线上通过，管理员同样遵守，必须走 PR；不要求单人仓库无法自批的人工 approval。修改策略前先回读远端现状并确认授权，不覆盖其他维护者的规则；不能仅凭本地 JSON 宣称门禁已生效。获准应用后使用 `gh api` 回读 `main` 的分支保护，核对 required checks、检查来源与 `enforce_admins`。

## 故障应定位处理，不应绕过边界

| 现象 | 处理 |
|---|---|
| 版本拒绝 | 按 `.nvmrc` 切 Node，核对 npm engines；不关闭 engine-strict |
| 浏览器下载或启动失败 | 检查网络/系统库；用 `FLIGHT_TEST_BROWSER=headless-shell` 或 `PUPPETEER_EXECUTABLE_PATH` 指定本机兼容 Chrome/Chromium 或已验证的 `chrome-headless-shell`，或走干净容器；`npm run doctor` 验证启动，不因此跳过浏览器 suite |
| Docker 连接失败 | 启动本地 Docker，确认 Unix-socket context；不要接远端共享引擎 |
| 端口占用 | 改用另一对端口；不要杀死来源不明的进程 |
| 本地页面无航班 | 核对快照日期；旧快照不是程序启动失败。按 [数据技能](../.claude/skills/flight-crawler-data/SKILL.md) 授权更新，不自动爬取 |
| 管理页不可写 | 默认未配置登录，拒绝访问是预期；不是设置旧 ADMIN_TOKEN 就能恢复 |

平台授权只在实际需要生产任务时重新建立，见 [部署与运维](DEPLOYMENT.md)。
