# Web 配置页

依照 DSH `ui-plugin-manager` 的 `plugins.row.config` 契约实现，作为本 bundle 的浏览器半侧发布，不是独立 Web 服务，也不修改 DSH 源码。

## 打开与构建

```powershell
pnpm install --ignore-scripts
pnpm run build
```

构建同时生成 Host TypeScript 输出与 `dist/client.js`。后者是 DSH ModuleLoader 的惰性 factory，使用 Web shell 提供的 React，不捆绑第二份 React、Host 运行时、数据库或 WebSocket 客户端。

在受管 profile 中安装或更新此 bundle 后，启用 bundle 的 Loader 行（这不等于启用 `onebot.enabled`），打开：

**插件 → 已安装插件 → OneBot 多人格记忆 → 组件 onebot-personality → 配置**。

- 配置 key：`dsh-onebot-personality#onebot-personality`。
- Host namespace：`onebot-personality`，由组合包 patch 的行 ID 决定。
- `./client` 导出：`dist/client.js`；类型：`dist/src/client/index.d.ts`。
- 需要 Host 暴露该行配置且当前 Peer 有插件页与配置访问权限；只读 Host 会禁止写控件。
- bundle 或包名 Loader 行关闭时，配置注册与样式一同卸载。

本次源码构建不会安装/启用当前 profile，也不会连接 QQ。现有安装如果尚未重新读取新增的 manifest，需要通过正常插件更新/重新加载流程或重启 Host 后刷新浏览器；没有同 checkout 的 `dev:web` watcher 时，不保证修改自动出现在已经打开的 GUI。

## 持久会话列表恢复

浏览器侧还可选注入 DSH 公开的 `sessions`、`remote` 服务。仅收到 `onebot-personality-` 自有会话的 `api-session/removed` 通知后，调用公开 `sessions.refresh()` 重新获取 Host 列表；不持有 Host Agent、不修改核心 manager、不伪造 `session/created` 或 `api-session/added` 事件，也不为其他插件会话触发刷新。没有这两个客户端服务时，配置页仍可独立使用。

当前宿主把每轮 Agent dispose 带来的 Session 卸载通知当作列表移除，因此该条目可能**短暂消失，随后以持久化冷会话重新出现**，不是无闪烁保留实时会话。适配会依次等待两次 `refresh()`：第一次排空可能早于移除启动的 single-flight 请求（该请求中的 remove mutation 会覆盖返回的冷会话）；第二次在其结束后重新拉取。批量通知合并，拉取期间再次 dispose 会补一次对账；快速 resume 的 added/status 仍交给宿主按顺序合并。Host 不再列出的会话不会被适配补造。

卸载时取消事件监听，不再启动后续刷新；公开刷新接口不支持取消已开始的读取。刷新异常仅记录无消息正文的固定诊断，不轮询重试；Host 连接恢复流程、下一次自有会话移除或页面刷新可重新对账。该方案只修复列表展示，不恢复已经中断的工具调用、回复或历史 checkpoint，也不保证已经打开的会话视图自动重新附着。

## 表单分组

| 分组 | 内容 |
| --- | --- |
| OneBot 连接 | 正向 WS 地址、只写令牌、机器人身份、连接/动作/心跳超时与重连 |
| 私有存储 | 独立绝对路径、部署者的外部权限检查确认 |
| 允许来源 | 每行一个群号或私聊 QQ 号，保留字符串精度；空列表拒绝全部 |
| 人格管理 | 增删人格、稳定 ID、名称/别名、提示词、背景、风格、性格倾向、可见范围、逐槽模型及默认空的 allowedTools 工具白名单 |
| 会话绑定 | 默认人格、群/私聊到人格的映射 |
| 五阶段模型 | router / recall / reflect / retain / reply 的继承或显式 Provider + Model、推理强度、预算 |
| 当前消息图片理解 | 默认关闭；独立外发确认、Router 图片分类独立开关、精确 HTTPS 域名允许列表、图片数量/字节/像素/最长边和超时，详见[识图指南](current-message-vision.md) |
| 预算与容量 | 在线/留存并发、调用次数、速率、Token、队列及字节上限 |
| 长期记忆 | 刷新、清理、重试、时区（反思缓存未实现，必须关闭） |
| 安全边界 | 私聊共享、远程明文 WS、成员缓存、脱敏与日志 |
| 回复执行 | direct / dsh-session、工作区根目录、输入 Token 上限和最大步数；工具白名单按人格配置，详见[DSH 回复后端](dsh-reply.md) |

原生 schema 为表单约束的唯一字段来源，使用与 Host 运行时相同的 `parseConfig` 检查范围、路由成对填写、人格/绑定引用、重复 ID 和共享确认等跨字段约束。数字或必填项不合法时阻止保存；不把用户输入或令牌拼进错误提示。页面提供中英文文案和窄屏布局，沿用 DSH 主题变量。

## 保存语义与安全

- 输入仅在组件内存中暂存；切换分组保留草稿，离开配置页/关闭 bundle 丢弃未保存修改。不会使用 localStorage、日志或 URL 保存草稿和令牌。
- **保存配置**将本次所有操作一次提交给 `form.mutate(operations, expectedRevision)`。**放弃修改**重新显示最近的 Host 快照，不写入。
- 首次编辑时固定 namespace revision；Host 在别处改动后保留草稿但禁止保存，必须放弃并重新编辑。不会自动合并或重发。
- 普通字段只发送修改的叶路径；人格和绑定等数组合并成数组根写入，不重写含被脱敏 token 的 `onebot` 容器。
- **恢复继承**发送 `unset`，恢复 composition/base 值，不保证等于空值或 schema 默认。数组内字段恢复后作为所在数组整体编辑提交。
- token 输入始终不回填 Host 或 base 中的秘密，即便它们意外未脱敏。留空保留现有值；输入新值才替换；**清空令牌**显式 `set ''`；**恢复继承**为 `unset`，可能重新使用上层令牌。这些操作在保存前显示各自的待执行状态。
- 保存被 Host 拒绝时保留草稿；连接失败时结果未知，禁止再次提交，提示刷新后核对，不能声称没有保存或已经保存。
- 把连接从禁用改为启用时，保存前还需确认身份、允许列表、私有目录和独立授权。保存可能触发 Host 立即连接，页面不会试连或擅自启用其他服务。
- 顶部徽标只表示 Host 已保存的启用配置，不是实时连接状态。

## 验证与限制

原 Web 配置实现新增了 24 项草稿模型、真实 React/jsdom 交互与 ModuleLoader 产物测试，覆盖保存/放弃、只读/缺失配置、版本冲突、令牌操作、校验和注册清理。加入当前消息识图和回复执行后，页面按 schema 呈现十一个分组；`pnpm run check` 当前完成：857 项，851 通过、0 失败、6 平台/权限跳过。原有归档不含本次识图改动，部署时须重新构建/打包并按部署指南离线校验；打包校验要求 Web 导出及 factory 产物存在。

已用本机 Chrome headless 对隔离 fixture 做桌面（1280px）和窄屏（480px）截图检查；fixture 不连接 Host，保存不提交。jsdom 是 DOM/交互测试；隔离截图也不等于 DSH 实际主题验收或当前 `http://127.0.0.1:3080` 的安装联调。未通过本页进行真实 QQ、模型或知识外发验证；这些仍需部署者独立授权和验收。

开发依赖安装保留上游既有的 `ppu-paddle-ocr` / `onnxruntime-node` peer 版本警告，本次不改变 OCR/推理运行时版本。
