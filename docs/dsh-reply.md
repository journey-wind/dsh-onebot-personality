# DSH 会话回复后端

`replyExecution.backend: dsh-session` 使用宿主 Agent 执行回复，router/recall/reflect/retain 保持原来的固定阶段。无需也不允许模型自行选择插件控制库或修改插件授权。

## 人格工具白名单

每个人格单独配置 `allowedTools`，Web 配置页“人格管理 → 回复工具白名单”使用英文逗号分隔，例如 `web_search, web_fetch`；自动去除名称首尾空格和空项，持久配置仍保存为字符串数组。空列表（包括旧配置的默认值）不开放工具；未知或未注册的名称会由宿主拒绝，不会自动扩大到全部工具。`run_code` 是 PTC 内部传输，不能填入白名单；PTC 模式的实际内层工具仍逐项检查白名单。工具可见性限制与执行时的 monotonic guard 同时生效，包含后续 Agent 作用域注册的工具。

```yaml
personalities:
  - id: assistant-main
    name: 小忆
    systemPrompt: 你是小忆。需要时查询公开网页，依据证据回答。
    allowedTools:
      - web_search
      - web_fetch
replyExecution:
  backend: dsh-session
  workspaceRoot: C:\personality\ds-onebot-session
  maxInputTokens: 24576
  maxSteps: 6
```

### 文件和命令工具

`allowedTools` 接受实际工具名，不是插件/分组 ID。`tool-fs`、`persistent-shell`、`compaction` 不能填在这里。工具不在全局注册时，先通过 `replyExecution.agentPreset` 显式挂载宿主已部署的 preset：

```yaml
replyExecution:
  backend: dsh-session
  agentPreset: standard
  workspaceRoot: C:\personality\ds-onebot-session
personalities:
  - id: assistant-main
    name: 小忆
    systemPrompt: 你是小忆。
    allowedTools: [read, read_image, write, edit, glob, grep, pwsh, job_list, job_output, job_kill]
```

`agentPreset` 默认空，不自动采用宿主默认 preset；旧配置保持不挂载。每次 create/resume 均先解析并挂载显式 preset，再设置白名单，未知 preset、挂载失败或未知工具仍报错，不静默过滤或放开全部工具。`standard` 在 Windows 提供 `pwsh`，不是持久 shell；后台任务通过 `job_*` 管理。`compaction` 是 preset 内部能力，不是可调用工具。挂载 preset 也会带入其中的上下文/生命周期能力；工具白名单不等于只挂载对应插件。

示例中的工具必须由宿主部署提供。白名单不代表免审批：每次工具调用继续宿主权限/审批链，派发前重查当前回复授权，融合本轮取消信号，等待工具执行收敛后再释放 Agent。工具写入、外发或后台操作可能产生不可回滚的副作用，超时不代表供应商侧效果已撤销。

**直接允许 `knowledge_*` 等宿主知识工具时，这些工具不经过插件 RecallEngine 的来源过滤。** `source-restricted` 只保证插件自己召回链路的隔离，不等于这些外部工具的范围授权。只添加部署者实际允许该人格访问的能力。

人格提示仍作为 `complete: true` 系统提示运行；只有显式填写 `replyExecution.agentPreset` 才挂载对应 preset，其他系统提示 section 仍可能被人格提示取代。宿主工具 schema、运行时上下文、工具原生权限策略仍由宿主提供。

## 步数、预算和输出

- 每个任务对应一个唯一用户消息 ID 和一个 turn，允许多个模型/工具 step。
- `maxSteps` 默认 6（1–32），每步模型调用都计入原在线 `onlineMaxLlmCalls`、累计 token 和 provider 配额，并受回复及在线绝对截止时间限制。重试也计入调用预算。
- 估算包含系统提示、消息历史、工具定义；文本输出累计限制 128 KiB。单步输出上限仍来自 reply 路由。
- runtime-context、工具注入上下文不是新的普通用户输入。混入别的普通用户消息会被拒绝。
- 只发送最后一条完整 assistant 文本，不拼接工具前言或 reasoning。工具结尾即便把 turn 标成 completed，没有最终纯文本仍不算成功回复。
- 多步执行后可能已产生工具效果，不能因后一步预算/图片错误自动重跑整个回复；DSH 后端不执行 direct 路径的图片降级重试。

## 持久化和释放

同一会话的预约覆盖准备、create/resume、工具执行、flush、checkpoint 及 dispose；并发进入返回 busy，不抢占已激活的外部 Agent。每轮开始读取持久化 `open(id, 'read').read()`，不依赖可选的 `stat().eventCount`。恢复后的日志前缀必须匹配已验证日志，不接受无归属的 pending inbox。

每轮 idle 后通过 `sessions.flush()` 落盘，再读取持久日志并校验本轮完整输出。`completedEventCount` 仅记录当时观察到的持久事件数，作为诊断信息；不要求它与内存事件数或旧记录相等。标题、权限或模型元数据追加不会仅因改变事件总数而阻止回复。会话 ID、工作目录、日志连续性、恢复前缀、来源权限和本轮最终输出校验仍然保留；读取或 flush 失败仍会报错。取消、权限撤销或持久化失败不会伪造计数。结束时释放 Agent 和写句柄；读句柄即使业务取消也会关闭。

宿主 `purpose: session-title` 辅助请求使用宿主自己的路由、预算和截止时间，不参与正式回复的参数比较、调用计数或失败状态。其他请求（包括 compaction）不会因此跳过回复校验。

客户端仅用公开列表刷新接口恢复自有持久会话，可能短暂消失后重现；不缓存 Agent、不修改宿主。详见[Web 配置页](web-configuration.md#持久会话列表恢复)。已经打开的视图不保证自动重新附着。

## 旧失败记录

之前只写了 intent、没有 `completedEventCount` 的记录不再仅因缺少计数而触发 `dsh-history-unverified`；旧计数与现存日志长度不同也不阻止处理新输入。已有日志正常时恢复该会话；日志不存在时可为新输入创建会话，不按旧计数拒绝。仍跟踪同会话旧输入的来源依赖，并保留会话身份、工作目录和恢复内容检查。

这不会自动重试旧回复、删除失败记录、补造旧计数或重放 QQ 消息/工具调用。旧失败轮次及未知工具副作用仍按原记录保留；新输入独立执行。若存在无归属的 pending inbox、日志损坏或权限失效，仍按对应错误拒绝，不用计数绕过。

## 验证范围

回归使用真实 Cordis 事件/服务接口、SDK Session 事件和离线持久化/Agent fixture；不进行真实 QQ 发送或模型、工具外发。构建产物需要通过正常插件重载/更新流程载入；客户端更新需刷新当前 GUI，没有验证 dev:web watcher 时不承诺自动热更新。
