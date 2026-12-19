---
name: flight-crawler-test
description: 随心飞单测、浏览器回归、干净环境验收与测试故障排查。
---
# 先隔离，再按证据报告回归

1. 从仓库根执行 `npm run doctor`。缺依赖先 `npm run bootstrap`；需要无头轻量浏览器时设置 `FLIGHT_TEST_BROWSER=headless-shell` 后同样运行 bootstrap/doctor/回归（默认完整 Chrome，`PUPPETEER_EXECUTABLE_PATH` 优先，详见[快速开始](../../../docs/QUICK_START.md)）。不要让测试读取个人 dotenv、生产连接或真实账号。
2. 日常改动先用 `npm run test:local` 或 `npm run test:affected -- --unit-only` 缩小反馈范围；交付前仍运行完整入口。无 Chrome 或 PostgreSQL 时 `test:local` 只跑契约与后端非浏览器/非 PostgreSQL 单测，并明确标注未运行的浏览器、数据库与启动 smoke，不能当作完整通过；`test:affected -- --unit-only` 仍可能按改动选中需要 Chrome 或 PostgreSQL 的后端 spec。脚本断言、启动和回归命令如下：

```bash
npm run test:local
npm run test:affected -- --dry-run
npm run test:affected
npm run test:affected -- --base origin/main
npm run test:contracts
npm run lint
npm run test:startup
npm test
```

`test:affected` 默认比较工作区与 `HEAD`（含未跟踪文件）；分支相对主干的完整改动用 `--base origin/main`。它直接运行变更的测试文件，按 Jest 依赖关系、fixture 引用和模块路径映射后端与前端测试；浏览器套件按路径/脚本引用映射，无法匹配的应用源码保守回退全量浏览器套件并打印提示。`--unit-only`/`--e2e-only` 互斥，`--no-checks` 跳过默认的类型检查与变更文件 lint，`--dry-run` 只打印计划。运行 E2E 前按需构建前后端；若本次会执行前端构建，构建内 `tsc` 已覆盖前端类型检查，不再重复执行独立 `typecheck:frontend`。子进程只继承清洗后的测试环境，不读取生产密钥、模型开关或 Node 注入参数。选中测试需要 PostgreSQL 时默认启动临时容器（或使用已提供且通过校验的 `TEST_TRIP_AI_DATABASE_URL`）。它不替代完整 `npm test`。

`npm test` 默认创建仅绑定 127.0.0.1 的临时 PostgreSQL Docker 容器，结束后删除，不挂载生产数据。需本机 Unix-socket Docker context 和正在运行的 Docker Engine。已有 CI 临时库可通过 `TEST_TRIP_AI_DATABASE_URL` 提供，脚本仅接受 loopback 上名为 `flight_regression_test` 且无 URL options 的专用库；这不是“任何本机数据库都可用”的授权。

3. 完整入口调用 [统一回归脚本](../../../frontend/scripts/run-isolated-regression.cjs)：并行执行契约与双端构建，再并行执行后端 Jest、原生密码鉴权和池化浏览器 suite。后端 Jest 分为非 PostgreSQL 并行 unit 配置（`backend/jest.unit.config.js`）与共享测试库串行 PostgreSQL 配置（`backend/jest.postgres.config.js`）；12 个会碰 public/trip_chat 或做全局 DDL 的 spec 保持在串行配置，扫描测试 [backend/scripts/test-config.test.cjs](../../../backend/scripts/test-config.test.cjs) 会防止新数据库 spec 漏登记。浏览器 suite（16 套）均绑定随机端口、使用独立随机 schema/临时目录；`database-budget`、`history-retention`、`trip-costs-ui` 会共享 public/trip_chat，因此在浏览器池中互斥运行。缺数据库、构建失败和跳过都不能算通过；新增 smoke 要注册到 [覆盖清单](../../../frontend/scripts/regression-coverage.cjs)。

在 8 核及以上机器上默认启用流水线重叠（`FLIGHT_TEST_PIPELINE=1` / `0` 可强制开关；低核机器默认关闭以避开时序争用）：后端契约、构建、unit/PG 测试同时启动；前后端构建完成后，不访问数据库的浏览器 suite 立即与后端测试并行；访问 PostgreSQL 的浏览器 suite 等到后端 PostgreSQL spec 结束后再运行。缺省工作池上限：`FLIGHT_UNIT_WORKERS` 默认 `min(4, CPU-1)`，`FLIGHT_E2E_WORKERS` 默认 `min(3, CPU-1)`。`npm test` 会转发这些变量，例如：

```bash
FLIGHT_UNIT_WORKERS=3 FLIGHT_E2E_WORKERS=2 npm test
FLIGHT_TEST_PIPELINE=0 npm test
npm --prefix backend run test:unit -- --runTestsByPath src/modules/crawler/json-query-gate.spec.ts
npm --prefix backend run test:postgres
```

注意并发边界：当前未给每个 PostgreSQL spec 分配独立数据库/schema，因此共享库 spec 仍串行；浏览器池的共享 `public/trip_chat` 套件也不与其他共享库套件并行，避免 `TRUNCATE`/DDL 竞态。直接使用旧 `npm --prefix backend test` 时默认仍运行全部 spec，适合单个调试；受 JSON/并发可用性约束的测试不要依赖并行时序。

4. 按模块缩小反馈范围，最后仍回到完整入口：

```bash
npm --prefix backend test -- --runInBand --testPathPattern='trip-agent|trip-conversation'
npm --prefix backend test -- --runInBand --testPathPattern='site-admin|flight-mcp'
npm --prefix backend test -- --runInBand --testPathPattern='trip-ai-budget|deepseek-trip-model'
npm --prefix backend test -- --runInBand --testPathPattern='trip-telemetry|trip-settings|trip-chat-prompt|trip-lab'
```

这些 Jest 命令不会替你准备 PG；集成断言以 `npm test` 的完整结果为准。根目录 lint 只检查开发工具；业务改动另运行受影响文件 lint。后端旧 `npm run lint` 带 `--fix`，只读检查用 ESLint CLI。

5. 新机验收运行 [快速开始中的容器链路](../../../docs/QUICK_START.md)。它从无 node_modules、无构建、无个人 HOME/凭证的 Linux 环境安装并启动浏览器与本地数据库；仅通过已安装工作区的测试不算冷启动。
6. 生产回归通过 [Flight regression 工作流](../../../.github/workflows/flight-regression.yml) 选择独立 lane。只读健康不等于持 Token MCP 通过；OAuth entry 不等于真实 GitHub 授权；隔离 OAuth 只模拟供应商网络，应用回调/会话/数据库是真实的。付费模型仅在明确授权后运行独立 Trip 工作流，不增加或重置生产预算来强行跑通。
7. `production-mcp` 是需要专用 `sxf_` fixture Token 的可选手动 lane；本仓库有意不长期配置 `production-mcp-regression` environment 的 `FLIGHT_REGRESSION_MCP_TOKEN`，未配置时不计为线上回归缺口。`production-readonly` 已覆盖匿名 `/api/mcp` 401、AI 状态和快照新鲜度，完整隔离回归覆盖 MCP 工具、Token 与额度逻辑。仅在改动 MCP 鉴权、额度、工具返回或部署环境变量后，临时在 `/#/user-management` 给专用回归用户发放 Token、写入该 environment secret 手动跑一次，完成后撤销或轮换 Token。

## 上下文加载与模型选择分开验收

变更项目指令、路径规则、技能或 Agent CLI 版本时，按 [快速开始](../../../docs/QUICK_START.md) 运行 `npm run test:context`。固定版本的真实 CLI 在临时 HOME 中连接本地协议桩，验证匹配与不匹配规则、技能发现和正文按需加载，以及只读工具集拒绝写入；不使用生产凭证或外部模型。协议桩预设 Read/Skill 动作，不能证明模型会主动选对技能；自然语言任务效果未执行时明确标为未验。

## 输出实际覆盖，而非“全绿”

报告提交/工作区版本、环境、命令、通过/失败/未运行项目，以及谁是真实实现、谁是网络 fixture。超时先定位阶段；不要重试付费 POST 或把旧快照无覆盖当无匹配。生产诊断转 [运维入口](../flight-crawler-ops/SKILL.md)。
