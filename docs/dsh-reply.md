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

`agentPreset` 默认空，不自动采用宿主默认 preset；旧配置保持不挂载。仅新建或恢复 Agent 时解析并挂载显式 preset，再在本轮设置白名单；按 sessionId 找到的已有 Agent 沿用其实际 preset，即使它与当前配置不同也不重新挂载。新建/恢复时未知 preset、挂载失败或本轮未知工具仍报错，不静默过滤或放开全部工具。`standard` 在 Windows 提供 `pwsh`，不是持久 shell；后台任务通过 `job_*` 管理。`compaction` 是 preset 内部能力，不是可调用工具。挂载 preset 也会带入其中的上下文/生命周期能力；工具白名单不等于只挂载对应插件。

示例中的工具必须由宿主部署提供。白名单不代表免审批：每次工具调用继续宿主权限/审批链，派发前重查当前回复授权，融合本轮取消信号，等待工具执行收敛后再清理本轮保护并放行下一轮。工具写入、外发或后台操作可能产生不可回滚的副作用，超时不代表供应商侧效果已撤销。

**直接允许 `knowledge_*` 等宿主知识工具时，这些工具不经过插件 RecallEngine 的来源过滤。** `source-restricted` 只保证插件自己召回链路的隔离，不等于这些外部工具的范围授权。只添加部署者实际允许该人格访问的能力。

人格提示作为每轮独立注册、结束后移除的 `complete: true` 系统提示运行；新建/恢复时只有显式填写 `replyExecution.agentPreset` 才挂载对应 preset，已有 Agent 的 preset 不变，其他系统提示 section 仍可能被人格提示取代。宿主工具 schema、运行时上下文、工具原生权限策略仍由宿主提供。

## 步数、预算和输出

- 每轮对应一个唯一 DSH 用户输入 ID 和一个 turn，输入中可包含多条同主题 QQ 原始消息，允许多个模型/工具 step。
- `maxSteps` 默认 6（1–32），每步模型调用都计入原在线 `onlineMaxLlmCalls`、累计 token 和 provider 配额，并受回复及在线绝对截止时间限制。重试也计入调用预算。
- 估算包含系统提示、消息历史、工具定义；文本输出累计限制 128 KiB。单步输出上限仍来自 reply 路由。
- runtime-context、工具注入上下文不是新的普通用户输入。混入别的普通用户消息会被拒绝。
- 只发送最后一条完整 assistant 文本，不拼接工具前言或 reasoning。工具结尾即便把 turn 标成 completed，没有最终纯文本仍不算成功回复。
- 多步执行后可能已产生工具效果，不能因后一步预算/图片错误自动重跑整个回复；DSH 后端不执行 direct 路径的图片降级重试。

## 同会话复用、等待和持久化

每次按固定 sessionId 从 DSH Agent 注册表查找对应实例，不在插件另建 Agent 实例缓存。已有 Agent 不因存在而返回 busy：先等待 `whenIdle()`，再核对注册表实例与工作目录；等待期间实例被替换时重新查找。没有实例时才读取历史并 create/resume 同一 Session，验证持久日志前缀；不接受无归属的 pending inbox。只有 Session、没有 Agent 的异常占用交给宿主 resume 处理，恢复或写句柄错误原样报告，不无限轮询。

同会话请求按进入顺序排队，覆盖准备、执行、工具收敛、flush、checkpoint 和本轮清理；不同会话可并行。等待计入当前请求既有截止时间，不重置超时。等待别人的 Agent 时取消只退出本次等待，不取消对方；本轮已提交后取消会传到本轮工具和驱动，并等待它们收敛再释放队列。创建/恢复使用所属运行时的生命周期信号，不捕获本轮超时；若创建期间请求取消，等该次创建收敛并登记生命周期清理后退出，不重复创建。

绑定返回的可调用生成函数同时提供可选 `waitForIdle(conversation, context)`：用于在线流程在冻结候选消息前确保 DSH 会话已就绪并空闲。它执行当前授权和工作目录检查，可以 create/resume，但不写 reply intent、不提交输入、不安装本轮人格提示。它不承诺在返回后独占 Agent；正式提交前仍重新等待，并在 `runMaintenance()` 的真实空闲准备窗口内安装本轮配置与提交 followup，不在 maintenance 内等待 `whenIdle()`。

每轮重新安装并清理人格提示、工具白名单、授权保护及 request 输出上限；模型通过当前宿主 `agent.model.select()` 同步路由，不兼容的宿主明确报错。无本轮授权的 OneBot Agent 不能自行执行模型步骤或工具。每轮结束保留 Agent 供同会话后续轮次复用，不调用 dispose；插件仅登记自己 create/resume 的生命周期 disposer，在所属运行时停止时等待本轮收敛并释放。外部已有 Agent 不由本插件销毁。现有 token/调用预算保持不变，本次不增加预算机制。

每轮 idle 后通过 `sessions.flush()` 落盘，再读取持久日志并校验本轮完整输出。`completedEventCount` 仅记录当时观察到的持久事件数，作为诊断信息；不要求它与内存事件数或旧记录相等。标题、权限或模型元数据追加不会仅因改变事件总数而阻止回复。会话 ID、工作目录、日志连续性、恢复前缀、来源权限和本轮最终输出校验仍然保留；读取或 flush 失败仍会报错。取消、权限撤销或持久化失败不会伪造计数。读句柄即使业务取消也会关闭。

宿主 `purpose: session-title` 辅助请求使用宿主自己的路由、预算和截止时间，不参与正式回复的参数比较、调用计数或失败状态。其他请求（包括 compaction）不会因此跳过回复校验。

客户端仅用公开列表刷新接口恢复自有持久会话，可能短暂消失后重现；不缓存 Agent、不修改宿主。详见[Web 配置页](web-configuration.md#持久会话列表恢复)。已经打开的视图不保证自动重新附着。

## 排队消息的主题合并（两个后端）

规则仅定义在 `src/config.ts` 的 `TOPIC_MERGE` 代码常量中（默认启用，相似度阈值 0.85），不加入设置界面。沿用既有调用/输出预算，不增加 token 估算或按 token 拆分策略。

Worker 保持同会话互斥直到发送结束。DSH 后端先按 ID 等待 Agent 空闲，再冻结当前未处理消息；direct 后端直接冻结。冻结后新增消息始终归下一轮，不插入当前生成或工具步骤。

router 每次只接收一条消息自身的文本和已授权的自身图片，不提供其他消息或近期对话，统一返回 `{ topicText, mode, mergeable, images? }`；images 仅在实际提供图片时返回，条目为 index/kind/description/uncertainty。每条消息只执行一次分析，格式错误允许现有的一次同模型修复；不再另外调用模式或图片 router。首次主题和模式保留到消息终态，留队消息不重复提取；原图引用、图片描述和分析失败回退仅保留在运行时内存，终态或运行时停止时清理。纯指代、无可识别主题等独立处理。合并后的处理模式采用成员的最高级别。

通过 dsh-knowledge 为每个机器人、人格及群/私聊分别创建临时主题知识库，关闭主动召回和知识提示注入。文档正文仅主题，标题包含群号/私聊用户号等来源标识；同一会话完全相同的主题共享文档以适配知识库正文去重。每条消息持久化自己的文档映射。主题不写入长期记忆库，但此临时库并非对通用 knowledge 工具的权限隔离。

只用实际 vector_similarity 分数，以最早待处理消息为种子比较候选，不要求候选彼此相似。搜索限定本会话冻结候选的 docIds，关闭 rerank/MMR；不同主题继续排队，允许越过它们合并后面的同主题消息。主题分析或向量检索失败时记录诊断，仅处理种子，不把关键词检索当作向量。不同配置快照不合并。

图片数量及大小按既有单图上限保守累计，超限的整条候选消息留队；为逐消息统一路由已经准备的图片及描述保留在运行时缓存，下一轮复用，不重复下载或调用 router。选中消息的图片统一编号并记录原消息关联。种子自身超限仍沿用单消息原有行为。

生成前一次事务记录主回复的 inputMessageKeys 与成员 mergedInto；调度器永不单独执行 mergedInto 任务，只创建一次 Outbox 发送。已开始任务失败、未知发送或重启不自动重放；成员的结果以关联主回复为准。授权和发送来源闭包包含实际选中的全部消息，原消息各自的 retain 任务不合并。消息终态、撤权或遗忘后清理主题映射，最后一个活跃引用结束时删除知识文档；删除失败保留映射并由现有 Worker 调度重试，不修改已发送结果。独立主题库保留供该会话后续复用。

## 旧失败记录

之前只写了 intent、没有 `completedEventCount` 的记录不再仅因缺少计数而触发 `dsh-history-unverified`；旧计数与现存日志长度不同也不阻止处理新输入。已有日志正常时恢复该会话；日志不存在时可为新输入创建会话，不按旧计数拒绝。仍跟踪同会话旧输入的来源依赖，并保留会话身份、工作目录和恢复内容检查。

这不会自动重试旧回复、删除失败记录、补造旧计数或重放 QQ 消息/工具调用。旧失败轮次及未知工具副作用仍按原记录保留；新输入独立执行。若存在无归属的 pending inbox、日志损坏或权限失效，仍按对应错误拒绝，不用计数绕过。

## 验证范围

回归使用真实 Cordis 事件/服务接口、SDK Session 事件和离线持久化/Agent fixture；不进行真实 QQ 发送或模型、工具外发。构建产物需要通过正常插件重载/更新流程载入；客户端更新需刷新当前 GUI，没有验证 dev:web watcher 时不承诺自动热更新。
