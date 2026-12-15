---
name: flight-crawler-test
description: 随心飞单测、浏览器回归、干净环境验收与测试故障排查。
---
# 先隔离，再按证据报告回归

1. 从仓库根执行 `npm run doctor`。缺依赖先 `npm run bootstrap`；不要让测试读取个人 dotenv、生产连接或真实账号。
2. 调试时选择专项测试；交付时运行完整入口。脚本断言、启动和回归命令如下：

```bash
npm run test:contracts
npm run lint
npm run test:startup
npm test
```

`npm test` 默认创建仅绑定 127.0.0.1 的临时 PostgreSQL Docker 容器，结束后删除，不挂载生产数据。需本机 Unix-socket Docker context 和正在运行的 Docker Engine。已有 CI 临时库可通过 `TEST_TRIP_AI_DATABASE_URL` 提供，脚本仅接受 loopback 上名为 `flight_regression_test` 且无 URL options 的专用库；这不是“任何本机数据库都可用”的授权。

3. 完整入口调用 [统一回归脚本](../../../frontend/scripts/run-isolated-regression.cjs)：契约测试、双端构建、后端 Jest、7 套浏览器 suite。缺数据库、构建失败和跳过都不能算通过；新增 smoke 要注册到 [覆盖清单](../../../frontend/scripts/regression-coverage.cjs)。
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
