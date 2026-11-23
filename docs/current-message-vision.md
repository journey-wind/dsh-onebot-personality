# 当前消息图片理解 / Current-message vision

## 明确启用与隐私 / Explicit opt-in and privacy

默认 `vision.enabled=false`。启用须设置 `vision.confirmImageDisclosure=true`，并提供非空的精确 `vision.allowedHosts`。图片经插件和 Host 附件服务验证、规范化后，以 DSH 原生 `ImageBlock` 交给 **reply 模型供应商**，不是只发送一个 `@file` 路径字符串。

**`vision.classifyWithRouter` 是默认关闭的独立授权开关**。开启后，原图也会发送给配置的 **router 模型供应商**；事实图片描述可用于在线 recall/reflect，回复确认并封存后，合法且经脱敏的文字观察也可发送给原快照的 **retain 模型供应商**。不同槽位可能对应不同供应商；旧配置、旧快照缺少此字段时保持关闭，不能用仅向 reply 外发的确认代替此授权。

Host 附件服务可能持久保存规范化图片，供应商及其备份也可能保留数据。清理易失候选、遗忘消息或停用功能，**不保证附件、旧 SQLite 页面/WAL、备份或供应商副本已物理删除**。本次没有修改当前 profile 配置、安装/启用其他组件或主动进行真实 QQ/收费模型测试。

Disabled by default. `confirmImageDisclosure` authorizes reply images and Host attachment retention. Enabling `classifyWithRouter` separately allows images to reach the router provider, factual descriptions to reach online recall/reflect providers, and sanitized text observations to reach the retain provider after a reply is confirmed and sealed. Older settings keep classification off. Images use native DSH attachments, not path-only prompts. Physical deletion of Host/vendor/backup copies is not guaranteed.

## 处理流程 / Routing

```text
当前直接图片段 URL → 安全下载、验证、规范化 → Host 图片附件（只准备一次）
                                             │
classifyWithRouter=false：文字 router → 可选 recall/reflect → reply（原图）
                                             │
classifyWithRouter=true：router（原图＋文字）
                         ├─ 全部表情包 / 无法判断 → reply（原图）
                         └─ 含事实图片 → 推测性描述 → recall/reflect 检索整理 → reply（原图＋证据）
```

- router 按实际可用的原图编号返回 `meme / factual / uncertain`；缺失、重复、额外编号或字段、空的事实描述均拒绝。全表情包强制直接回复，无法判断则直接回复或澄清，不编造描述。含事实图片时至少进入 recall，也可进入 reflect；模型不能借输出改路由配置、身份、授权、知识库或工具。
- 描述最多每图 256 字符，不确定性最多 128 字符，整个分类 JSON 最多 4096 UTF-8 字节。router 在原槽位内最多一次 JSON 修复，共享绝对截止时间和累计调用预算；修复仍携带同一批原图。失败时明确提示分类未完成，直接交 reply，不凭空生成检索词或启用隐藏模型。
- 仅 `factual` 描述作为检索种子。在线 recall/reflect 接收的 `visualObservations` 明确标记 `inferred=true`、`trustedAsFact=false`，不能冒充用户原话或可引用的观点；表情包和不确定描述不作为检索词。即使规划模型输出空查询或失败，也有有界的事实描述词法查询兜底。
- 单条查询最多 512 UTF-16 单位且不切断代理对，最多 8 条；八张事实图片共享七个视觉查询槽（末两张合并并有界裁剪），至少保留一个槽给规划查询/用户意图。检索仍只走原有来源授权与证据闭包，不扩大访问范围。
- 原图只传 **router/reply**，不传 recall、reflect 或 retain。reply 可结合原图、描述和合法观点回答，但不能引用图像观察作为记忆证据。
- 合法图片观察可在发送前随回复记录暂存为脱敏文字，不保存原图或地址。只有回复确认并封存后，后台 retain 才读取本轮入站文字和这些观察，用于提取归属为 `visual-description` 的事件；文字观察本身仍是推测；不读图片回复正文，不生成宿主情绪、观点或反馈反思。未经授权或未确认的轮不进入留存；图片回复仍不进入近期助手机器人历史。

## 范围 / Scope

- 仅当前消息**直接 `image.data.url`** 提供的 HTTPS 地址。不从普通文本、引用、合并转发或历史消息猜测 URL，不遍历 QQ 或 SnowLuma 缓存，不把 `file`、MD5、资源 ID 当成本地路径，也不调用未适配的 SnowLuma 取图接口。
- 精确域名匹配，拒绝重定向、本机/私网/保留 IP，验证全部 DNS 结果并固定连接地址；不携带 OneBot token、Cookie 或其他认证头。不支持 HTTP、内联 base64、任意本地文件或需要额外认证的下载。
- JPEG/PNG/WebP/GIF 经过真实解码，原始像素、尺寸、格式和编码字节同时受更严格的 Host 限制。去除元数据并缩小最长边；可识别的 GIF/WebP/APNG 动图只读首帧并提示。
- 图片候选按消息身份/正文哈希绑定，处于有界易失 sidecar；持久消息不保存 URL、图片字节、附件引用或本地路径。固定容量 64 条、1 MiB 候选元数据；不逐出在用图片，拒绝/完成/超时/遗忘/停止时释放。重启不恢复图片、不重放旧回复。
- 保留五个槽位，不新增 Agent 或读图工具循环，不暗中切换供应商；机器人出站仍仅为纯文本，不新增发图/发表情能力。

## 配置 / Configuration

| 字段（`vision.` 前缀） | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `false` | 显式开启当前消息图片理解 |
| `confirmImageDisclosure` | `false` | 启用时必须确认 reply 外发和宿主留存边界 |
| `classifyWithRouter` | `false` | 独立授权 router 看原图；描述可用于在线 recall/reflect，脱敏观察在封存后可供 retain；旧配置默认关闭 |
| `allowedHosts` | `[]` | 最多 128 个精确、规范化的小写 ASCII DNS 主机名，启用时非空 |
| `maxImages` | `4` | 1–8 张 |
| `maxImageBytes` | `5242880` | 单图最多 5 MiB，配置范围 1–20 MiB，不能超过消息总量 |
| `maxMessageBytes` | `12582912` | 默认单消息累计 12 MiB，配置范围 1–40 MiB |
| `maxPixels` | `20000000` | 原始单图解码像素上限，范围 1–80000000 |
| `maxDimension` | `2048` | 规范化最长边，范围 1–8192，不扩大 Host 限制 |
| `timeoutMs` | `10000` | 图片准备总超时，范围 1–120000ms，仍受在线总截止时间约束 |

`allowedHosts` 只能填写域名，例如 `images.example.com`（只是格式示例，不是 QQ 图片域名）；不带 `https://`、路径、参数、端口、用户信息、IP、通配符或尾随点。大小写/空白不规范和重复项会拒绝。国际域名先转换为规范小写 ASCII/Punycode。允许列表不能绕过 DNS、公网地址及重定向检查。

## 图片输入容量 / Image input capacity

- 每次 router/reply 调用都检查实际路由的图片能力及上下文窗口，优先使用适配器提供的请求图像投影尺寸；不可用时以规范化附件的原尺寸估算，不读取供应商计价接口。
- 每图输入估算为 `max(8192, 128 + 256 × ceil(width/512) × ceil(height/512)) + estimateTextTokens(JSON.stringify(ImageBlock))`。最后一项是 UTF-8 字节加固定开销；这不是供应商精确 Token 数、账单或实际用量上界。
- 插件累计调用次数并按各 provider 的请求次数限流，不按图像或文本 Token 设定本地配额。router JSON 修复仍占一次调用；在线流程仍为最终 reply 保留调用次数和时间。每次派发前检查输入估算和 `maxOutputTokens` 是否适合该模型的上下文窗口。
- 明确未派发的图片请求可在能力或容量不足时降级为文本，不重发已经提交的模型请求。
- 使用公共 Cordis `global:true, prepend:true` 观察 adapter 注册和跨 fiber 的 provider 配置更新，在 prepared call、容量核验、配额和授权等待后重查代次与来源；没有观察器时不发送图片。不为不报告内部变化的任意第三方适配器提供通用代次证明。
- 附件服务使用公共 `ctx.inject(['attachments'])` 绑定一次激活的生命周期凭证，结合所属 fiber 状态、严格可用性和同隔离域的服务变更通知校验；**不比较 `ctx.get()` 返回的代理对象身份**。来源/撤权检查仍优先执行。图片准备各异步边界、模型派发前及结果返回后都检查凭证；卸载、替换或停用会永久撤销旧凭证，旧异步结果不可复活。恢复图片能力需由 Host 重建运行会话，现有会话不会擅自借用新服务；插件不关闭借用的附件后端。

## 启用与诊断 / Enablement

1. 构建/更新 bundle 并按 Host 正常机制重载。源码构建不等于运行实例已重载，也不保证当前 GUI 自动更新；本次不修改当前 profile 配置或重启现有服务。
2. Host 须挂载兼容 `@deepseek-ai/dsh-attachment@0.2.1-rc.3` 的附件后端。关闭识图不要求该服务；启用但缺少服务会阻止运行。插件不自动安装/启用附件后端。插件侧真实解码依赖固定 `sharp@0.35.5`。
3. `models.reply` 必须明确支持 image 输入及可观察的上下文。开启 `classifyWithRouter` 时，`models.router` 也必须支持图片，不能只配置文本路由。无需专用计价；未知/不支持的图片能力仍然拒绝。
4. 图片分类启用且 router 没有显式输出/超时限制时，新快照采用 **1024 输出 Token / 20 秒**，用于有界 JSON 描述；原文本 router 默认仍为 256 / 10 秒。显式配置的较小限额不会自动放宽，可能导致分类降级。
5. 在 Web 的 Vision / 当前消息图片理解分组填写实际精确域名、确认外发边界、启用识图；要使用新分流，再明确开启 **Router 图片分类**（`classifyWithRouter=true`）。QQ 身份、允许列表、模型调用和真实发送仍需独立正确配置与授权。
6. 重载后用新的无敏感图片消息联调。旧任务按旧快照运行/不重放，不会因改配置而重新读取旧图片。

固定错误码用于区分 `image-input-unavailable`（候选丢失/不可恢复）、`image-capability-unavailable`（对应槽位不支持图片或代次不可观察）、`image-input-invalid`（图像参考无效）、`image-capability-changed`（路由代次变化）、`vision-attachments-unavailable`（附件生命周期尚不可用）、`vision-attachments-revoked`（原附件服务激活已失效）以及下载/解码限制。已知 Host 错误如 `ATTACHMENT_WRITE_FAILED`、`ATTACHMENT_READ_FAILED` 保留原固定码；未知异常按实际阶段收敛为 `image-preflight-failed`、`image-preparation-failed`、`image-download-failed`、`image-decode-failed` 或 `attachment-unavailable`，不再统一隐藏为 processing-unavailable。只允许明确枚举的安全错误码；不记录异常正文、cause、图片地址或凭据。分类不支持记录在 router 阶段；分类失败不会假装得出图片描述。未读取的图片逐项提示；若只有 router 读取成功而 reply 未收到原图，会明确说明只能参考 router 观察。带 `imageStatus=unavailable` 的图片不得猜测内容。

下载失败流保守占用其最坏字节预留；原始下载和最终附件分别受累计字节限制。跨 Session 最多保留两项在途本地解码和两项未结算 Host 保存。不可取消的 Host 保存可能晚到并留下不可达附件，但迟到结果不用于回复。图片回复只为送达进入临时 outbox，确认/失败/迟到确认/冷启动时清理正文，不生成 experience；这不是物理擦除承诺。

## 图片分类首次验收（历史记录） / Historical verification

使用 `pnpm run check` 完成了类型检查、Host/Web 构建和完整回归：**816 项，810 通过、0 失败、6 平台/权限跳过**。图片 router 在线集成测试 17 项通过，使用真实 LivePolicy、ProviderQuota、RecallEngine 和 Outbox。另有真实 Cordis 附件生命周期测试 11 项、模型调用生命周期边界测试 15 项、安全错误码测试 13 项，以及 10 项真实 Cordis + RuntimeSession + CurrentMessageImages + sharp 解码集成测试（不 mock prepare，仅下载/模型/QQ 和 Host 存储使用内存替身），覆盖代理身份不同仍正常识图、下载/metadata/Host 保存期间卸载、替换、遗忘和停止。

覆盖范围包括来源与 DNS 安全、真实像素校验、缺计价回退、两槽独立计价、结构化分类/JSON 修复、表情包分流、描述驱动的真实授权词法检索、推测标签、合法引用、共享预算、撤权/停止/重启和长期记忆隔离。

未主动执行真实 QQ 收发、收费模型请求、SnowLuma 缓存路径核验或当前 GUI 浏览器验收。现有 OCR 链的 `ppu-paddle-ocr@6.6.1` / `onnxruntime-node@1.21.0` peer 警告未擅自改动；本实现不使用该 OCR 链。
