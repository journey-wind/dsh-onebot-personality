# AGENTS.md

## 项目与入口

这是独立的 TypeScript DSH bundle，为 OneBot v11 提供多人格回复与来源受控的长期记忆。以 [README.md](README.md) 了解项目，以 [package.json](package.json) 核对工具链和宿主依赖版本。

- [src/index.ts](src/index.ts) 是 Cordis 插件入口，[src/config.ts](src/config.ts) 定义配置 schema。[cordis.patch.yml](cordis.patch.yml) 提供默认禁用的挂载配置。修改配置契约时，检查受影响的 `locale/` 和 `examples/`。
- `src/runtime/` 管理宿主生命周期、消息入口、任务和发送，`src/onebot/` 处理 OneBot 连接与协议，`src/llm/` 管理五个模型槽位（router、recall、reflect、retain、reply）。
- `src/policy/` 管理来源范围和实时授权，`src/memory/` 管理记忆、召回和知识库适配，`src/storage/` 管理持久化、提交屏障和进程所有权。回归测试在 `tests/`，可复用的隔离环境在 `tests/helpers/`。

## 开发与验证

- 使用 Node.js 24.9.0 或更高版本和 `package.json` 固定的 pnpm 版本。需要安装依赖时执行 `pnpm install --ignore-scripts`。依赖变更时保持 `pnpm-lock.yaml` 与 `lockfiles/dependencies.yaml` 字节一致。
- 保持 TypeScript 严格检查和 NodeNext ESM 约定。相对导入使用编译后的 `.js` 扩展名，纯类型导入使用 `import type`。
- 使用 `pnpm run typecheck` 检查类型，`pnpm run check` 执行类型检查、构建和完整测试。只验证特定行为时，先运行 `pnpm run build`，再用 `node --test dist/tests/<名称>.test.js` 跑相关测试。纯文档改动检查内容和链接即可。
- 涉及分发包时，按 [docs/deployment.md](docs/deployment.md) 构建并运行 `pnpm run verify:package`，需要验证安装时使用独立临时 profile。历史结果和平台跳过原因见 [docs/verification.md](docs/verification.md)。

## 行为与数据边界

- 保持默认禁用和显式允许列表语义。使用测试桩、loopback 网关和隔离的 `DSH_HOME` 做常规验证。当前 profile 的安装或启用、连接真实网关、发送 QQ 消息及调用真实模型或 embedding/rerank，分别按用户授权执行。凭据和真实聊天正文不得进入源码、示例、日志或测试夹具。
- 记忆读取和外部提交使用现有实时授权与来源闭包校验。正文写入走 content guard，撤权和遗忘先经持久删除日志阻断。知识库适配使用 `dsh-knowledge` 的公共 API。
- 保持任务原始路由快照和累计预算。发送结果为 `unknown` 时禁止自动重发，只有确认成功的分段进入 experience。关闭时先停入口和后台任务并排空提交，再关闭存储并释放 owner。
- 改在线回复或记忆管线时查 [docs/pipelines.md](docs/pipelines.md)，改启动、配置交接或停止时查 [docs/runtime-lifecycle.md](docs/runtime-lifecycle.md) 和 [docs/configuration-observations.md](docs/configuration-observations.md)，改存储或遗忘时查 [docs/owned-storage.md](docs/owned-storage.md) 和 [docs/bank-coordination.md](docs/bank-coordination.md)。
