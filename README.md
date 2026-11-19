# dsh-onebot-personality 0.1.0

独立TypeScript DSH bundle，按[实施计划v2原始参考](docs/implementation-plan-v2.md)实现来源受控的多人格长期记忆。

**默认禁用，不自动连接/回复QQ，不安装当前profile。** Native可启用入口已在隔离环境完成依赖注入、连接、停止/卸载验证；真实QQ发送、真实模型、embedding/rerank仍须分别授权。SnowLuma已单独验证只读身份与1个协议元事件，未保存聊天正文。

## 能力

- router、recall、reflect、retain、reply五槽独立配置；人格覆盖、完整继承、不可变原任务快照及累计预算。
- Web 插件行配置页：分组编辑连接、人格、绑定、五阶段模型、图片理解、预算与安全；显式保存、revision 冲突保护、只写 secret token。详见[Web 配置页](docs/web-configuration.md)。
- 默认关闭的[当前消息识图](docs/current-message-vision.md)：精确 HTTPS 图片域名允许列表、有界下载与真实像素验证、Host 原生图片附件；缺少专用计价时有明确预算估算。独立开启 router 分类后，表情包直接 reply，事实图片描述驱动 recall/reflect 检索整理再 reply；不猜测 SnowLuma 本地缓存路径，不将图片或图片回复经验写入长期记忆。Host 附件和供应商可能保留图片，须另行确认。
- Native Schemastery配置与secret token；正向OneBot v11 Bearer/身份核验、允许列表、会话串行和字面text发送。允许范围内的任意正常入站消息均可触发回复，不要求名称、别名或 @ 匹配。
- 独立SQLite控制库/删除日志、跨进程owner、任务lease/checkpoint/重试；unknown不盲目重发，只有确认成功的普通文本回复分段进入experience；图片回复排除。
- [事实专用长期记忆](docs/pipelines.md)：原子事实/情绪提取、完整证据、时效标记与固定系统时间补全；同群ID或私聊ID范围内归并，原始消息和回复仅为证据，无事实零知识写入。实体/时间索引独立提取，四个固定模板共享事实并以dirty/CAS刷新。
- proactive-off owned knowledge bank、canonical/hash精确对账、版本激活与物理遗忘；独立向量修复追踪真实在途操作。
- 根级已观察配置策略日志，覆盖启动/停止交接；各SDK/body/commit边界仍同步核验当前配置与完整闭包。
- 默认 direct 回复不执行工具；可选 dsh-session 回复支持有界多步 Agent，按人格 `allowedTools` 白名单开放工具（默认空），仍受宿主权限/审批限制，不执行 CQ 代码。直接开放宿主知识工具不经过插件来源过滤，详见[DSH 回复后端](docs/dsh-reply.md)。原创 SVG 与中英文显示资源。

## 已验证与限制

本轮原子事实改造完整回归 **990项：982通过、2失败、6平台/权限跳过**；类型检查和构建通过。两项失败为临时主题索引合并引用夹具、缺失图片降级断言，用户明确本轮暂不处理，不宣称完整回归全绿。事实提取、归并、模板、固定引用、并发CAS与原生knowledge冷恢复相关测试通过；详见[验证记录](docs/verification.md)。既有验证包含真实SQLite双进程/强杀释放、真实Cordis、真实knowledge公共API/冷重开、loopback网关及Native entry生命周期。实际安装检查使用独立临时home/profile，不改当前GUI；本轮未安装或启用当前profile。

不宣称：全历史穷尽摘要、自然语言必真、供应商远端取消、跨整个进程重启的连续速率预算、未观察离线配置历史可还原、整目录旧备份安全恢复、Windows DACL自动认证、OCR/真实模型或当前 profile 的完整浏览器联调已通过。详见[验证记录](docs/verification.md)与[边界说明](docs/open-issues.md)。

## 构建与使用

```powershell
pnpm install --ignore-scripts
pnpm run build # 同时构建 Host 与 Web 配置页
pnpm run test
Copy-Item pnpm-lock.yaml lockfiles/dependencies.yaml
pnpm pack --pack-destination artifacts
```

先读[部署/配置指南](docs/deployment.md)，使用[禁用示例](examples/disabled.json)或[五路模型示例](examples/five-routes.json)。供应商、账号和目录必须替换为受信配置；不要把真实token放进示例。宿主SDK使用精确peerDependencies，不捆绑宿主实现。

## 错误日志

插件通过 Cordis 内置的 `ctx.logger` 统一记录日志：服务端名称为 `onebot-personality`，浏览器配置模块名称为 `onebot-personality-config`。错误使用 `error` 级别，启动信息使用 `debug`，浏览器会话列表刷新失败使用 `warn`。输出位置、级别过滤、文件持久化及轮转由宿主的 logger / exporter 配置负责。

业务插件不再直接创建或追加独立错误文件，也不会删除或迁移之前生成的日志。错误记录通过结构化对象传入 logger，示例（时间、级别等由宿主补充，最终显示格式取决于 exporter）：

```json
{"component":"transport","code":"SOCKET_ERROR"}
{"component":"llm","code":"reply:provider-or-authorization-error","diagnostic":{"replyId":"fc0e9dd1-8621-46ae-8178-d0198ac8d68a","stage":"reply","phase":"stream","cancelled":false,"deadlineExceeded":false,"internalType":"StageError","internalCode":"provider-or-authorization-error","errorType":"Error","networkCode":"ECONNRESET","httpStatus":429,"message":"Request failed 429"}}
```

覆盖启动/配置、OneBot 连接与发送、会话、在线模型阶段和后台任务失败。`component` 表示模块，`code` 是稳定错误码。状态与持久化业务记录仍只保留原有稳定错误码，不附原始异常或诊断对象。

在线回复及原始模型异常的 logger 记录另带 `diagnostic`：

- `replyId` 关联同一次回复；`stage` 为 router / recall / reflect / reply，`phase` 指明 authorize / prepare / stream / structured-parse / recall-retrieve / outbox-prepare / outbox-send 等具体执行环节。
- `internalType` / `internalCode` 表示受控内部异常类型与固定错误码；`errorType` 为原异常类型的白名单分类（未知 SDK 名称归 `Unknown`），不会复制任意类名。
- `dsh-setup` 失败额外带 `setupStep`，区分历史读取、checkpoint、Agent 创建/恢复、工具/提示设置及工作区绑定；不改变原错误码或请求策略。
- 未采集到 `stack` 或采集中出现异常时附加 `capture`：版本、根异常值类型、`isError`、根 `messageType` / `stackType`、`stackEnabled`、`completed` 及可选 `failureStep`。`undefined` 表示读取结果为空，`not-read` 表示尚未读取，`read-failed` 表示属性访问失败；类型字段不记录原始值。`completed: false` 表示采集流程中途退出，不等于原异常没有堆栈。不会用日志调用处生成的新堆栈冒充原异常堆栈。
- `cancelled` 表示对应调用/流程的上层取消信号是否已中止；`deadlineExceeded` 单独判断对应截止时间。超时可能使上层信号也中止，两项可以同时为 true，不把所有取消都当作超时。
- 可用时提取白名单 `networkCode`（如 `ECONNRESET`）、100–599 范围的 `httpStatus`；安全读取最多三层 `cause`，不保存原始 cause 对象。
- `message` 按已知令牌、输入内容及常见凭据、URL、请求/响应正文标记脱敏后截断至 1024 字符。
- `stack` 默认记录捕获到的完整原始堆栈字符串，不脱敏、不截断，保留异常首行、绝对路径和全部帧；内部调用显式设置 `includeStack: false` 时关闭。该字段可能含令牌、提示词、聊天正文或其他敏感信息，`message` 的脱敏不适用于 `stack`。宿主 exporter 仍可能按自身规则限制显示长度。

除完整原始 `stack` 外，其他诊断字段的脱敏仍是针对已知文本和常见格式的尽力处理，无法保证识别任意正文或个人信息。请将宿主日志视为敏感数据，限制访问并在分享前复查。不会整体序列化供应商响应、请求或异常对象。`llm` 原始捕获与 `online` 业务包装可能各产生一条日志，可按 `replyId` 关联。等待依赖、禁用和正常配额等待不是错误，不会定时刷错误日志。logger / exporter 抛错不改变回复/重试行为，插件不会回退到 console 或自行写文件。

常见码：

| 错误码 | 含义 / 检查方向 |
| --- | --- |
| `SOCKET_ERROR` / `CONNECT_TIMEOUT` | OneBot 网关连接异常 / 连接超时；检查网关进程、地址与网络。 |
| `AUTH_FAILED` / `IDENTITY_MISMATCH` | 身份校验失败；检查令牌和预期机器人账号。 |
| `private-state-directory-required` | 独立存储目录未设置为绝对路径。 |
| `private-directory-precondition-unverified` | 尚未确认独立目录的私密性前提。 |
| `dsh-reply-host-unavailable` | DSH 会话回复能力尚未就绪。 |
| `reply:deadline` | 回复阶段超时；检查模型服务及回复时限。 |
| `owned-runtime-startup-failed` | 运行时启动失败；查看相邻的 bootstrap / session 错误码。 |

插件现有 `getStatus()` 仍返回运行状态及错误码；日志统一交给宿主 logger，不新增插件专用网页日志查看器。

### 模型返回正文日志

router、recall、reflect、retain、reply 五个槽位的完整文本返回均通过现有 `ctx.logger` 以 `info` 级别记录，无新增开关。logger 名称为 `onebot-personality:<槽位>`，唯一参数是模型返回的原始正文，不附加业务字段；JSON 输出不重新格式化，格式修复的每次完整返回分别记录，即使后续 JSON/schema 校验失败也保留该次返回。

仅在完整输出及现有调用后授权检查通过后记录；超时、取消、不完整流不新增半截正文日志，缓存或历史分析复用不重复记录。`dsh-session` 回复后端仅记录通过现有持久化与完整性校验的最终回复，不记录中间工具步骤、reasoning、用户输入、提示词、图片或整个会话事件。日志失败不改变模型调用、预算、格式修复、重试、降级或发送行为，原有错误诊断保持不变。

**模型正文不脱敏、不额外截断，可能复述聊天、记忆或图片描述。启用文件 exporter 后，这些内容会随宿主日志落盘；请限制日志访问并在分享前复查。** 时间、级别、名称和 JSONL 外层结构仍由宿主 logger / exporter 提供，不创建独立正文日志文件。

### 终端与每日文件输出

独立服务端入口 `dsh-onebot-personality/logger` 提供双输出 exporter，不由业务插件自动启用。在当前 profile 的用户 patch 层中加入：

```yaml
- insert:
    - id: host-logger
      name: dsh-onebot-personality/logger
      config:
        enabled: true
```

唯一配置项为 `enabled`，默认 `false`。改成 `false` 后停止接收新日志，并等待此前接收的文件写入完成。启用时：

- 所有服务端 logger 的 `error` / `info` / `warn` / `debug` 全部输出，不按模块筛选；不改变宿主其他 exporter 的级别。
- 同时输出到 DSH 启动终端和 `$DSH_HOME/logs/<profile>/host-YYYY-MM-DD.jsonl`。当前 web profile 对应 `C:\Users\hp\.dsh\logs\web`；日期按日志时间戳对应的系统本地日期分文件，记录内 `timestamp` 使用 UTC。
- 同日重启继续追加，跨日自动分文件，不自动删除历史；禁用不创建目录或文件。不回填启用前的内存缓冲。
- JSONL 字段为 `timestamp`、`name`、`level`、`args`。业务诊断在 `args[0].diagnostic`；完整堆栈保留，换行编码为 `\n`，每条记录仍占一行。普通 Error 的名称、消息、堆栈和 cause 也会保留。无法 JSON 序列化的参数回退为可读文本。
- 文件写入按接收顺序排队。终端或文件失败不会阻断另一输出；失败向标准错误输出简短告警，不递归调用 logger。
- 仅收集通过服务端 `ctx.logger` 发出的日志；不截获第三方直接调用的 console，不转发浏览器日志，也不把会话历史文件当作运行日志。

**这会保存所有模块的完整日志，可能包含凭据、绝对路径、提示词及聊天正文。请限制目录访问，分享前复查；此 exporter 不对其他插件日志进行脱敏。**

## 文档

- [验证记录](docs/verification.md) · [实施进度](docs/progress.md) · [兼容基线](docs/compatibility.md)
- [SnowLuma只读连接](docs/snowluma.md) · [部署与AstrBot重复回复检查](docs/deployment.md)
- [状态/备份边界](docs/storage-safety.md) · [独立SQLite](docs/owned-storage.md) · [Root配置交接](docs/configuration-observations.md)
- [知识适配](docs/runtime-adapters.md) · [Bank/遗忘](docs/bank-coordination.md) · [在线与retain](docs/pipelines.md)
- [生命周期/配额](docs/runtime-lifecycle.md) · [向量修复](docs/embedding-repair.md)

本项目原创代码与图标按MIT许可。dsh-knowledge保持独立依赖，不复制实现、不访问私有库；部署者须独立确认其许可证及外发配置。
