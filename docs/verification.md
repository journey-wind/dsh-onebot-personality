# 0.1.0 实际验证与分层验收记录

## 按回复轮次 Retain、观点刷新与反思

Node 24.22.1、pnpm 11.28.5。`pnpm run check` 的类型检查与构建通过；完整回归 **1035 项：1014 通过、15 失败、6 跳过**。15 项失败均在改动前的 `b2ad323` 基线复现：银行发布 5 项、旧派生 1 项、旧 retain 9 项。本次未把这些旧失败改作跳过，也不宣称全量通过。

新轮次封存、事件、观点时间、来源授权、后台队列、观点刷新、反思和反馈遗忘用例通过。隔离 Native 集成使用真实 Knowledge 公共 API、SQLite、loopback 网关和模拟模型，确认正文只在发送确认及封存后进入 Retain；冷开不重发、不重复提取。未连接真实 QQ、未调用真实模型、未部署到当前 profile。

## 群聊批量 Router、聊天存储与请求限流

Node 24.22.1、pnpm 11.28.5。类型检查和构建通过。批量 Router、主题索引、SQLite v2、会话以及隔离知识库集成的定向测试 54 项全通过；调整合并发送截止时间后，群聊回复、Outbox 和 WorkerLoop 定向测试 48 项全通过。两个集合有重叠，不合计为覆盖总数。

本轮完整检查结果为 971 通过、15 失败、6 跳过；这 15 项集中在银行发布、派生和 retain，修改前的同一工作区基线均已失败。未运行真实 QQ 或模型，也未安装到当前 profile。

## 原子事实长期记忆改造 / 历史结果

Node 24.22.1、pnpm 11.28.5。`pnpm run check` 已执行：类型检查与构建通过，完整测试 **990项，982通过、2失败、6跳过**，约32.09秒；命令退出1，不宣称全绿。

最终源码再次执行 `pnpm run typecheck`、`pnpm run build` 及本轮定向集合（facts/fact-index/retain/derived/recall/session/knowledge-real）：**145项全部通过**，约9.91秒；本轮涉及文件的 `git diff --check` 退出0（仅LF/CRLF提示）。

本轮覆盖原子数组、情绪 reported+inferred、完整原文null引用、事实ID＋固定版本完整summary引用、同批/跨消息归并、群/私聊ID隔离、时间补全跨日重试、无事实零知识调用、超容量续存、遗忘级联擦除、不重建失效事实、固定模板共享、并发版本pin和批量发布CAS。原生公共knowledge/真实SQLite/loopback＋模拟模型管线已更新为仅事实入库并通过冷恢复；本轮未调用真实QQ、真实模型/embedding/rerank、未安装当前profile、未启动替代Web服务。

用户明确本轮暂不处理的两项失败：

- `topic-index.test`：shared document remains until last reference finishes；夹具提交时报 `reply-merge-reference-invalid`。
- `vision-online.test`：`{"missing":true}` 图片缺失降级分支，断言实际1/期望0。

未判定以上两项的根因或历史归属，不隐藏失败，不修改对应产品功能。旧数据由用户自行删除，无自动迁移/清库。遗忘后只刷新仍有效独立事实，不重新提取旧消息、不恢复失效合并事实。

工作区已有用户未提交的模型日志/DSH回复改动，保持原样。整树 `git diff --check` 发现既有 `src/llm/dsh-reply.ts:377` 空白问题，不在本轮修改范围内。

## 环境与范围

2026-11-05 用户确认后，权限快照为 danger-full-access、禁止审批提示。Node实测24.22.1，pnpm11.28.5。所有命令在插件工作区执行；未安装当前profile、未启动替代Web服务，也没有继续ACL修复或绕过脚本策略。2026-11-06目标扩展后，另经授权只读连接SnowLuma核验账号/统计事件；仍未向真实QQ发送消息或调用真实模型。

pnpm install --ignore-scripts 退出0，真实锁文件与 dist 已生成。依赖安装脚本未执行。首次类型检查和首次完整测试的失败都实际调查/修正，没有跳过失败或伪造锁文件。

## 2026-11-06 摘要新鲜度与在线回复竞态修复

`pnpm run check`（typecheck、build、完整测试）最终退出 0：**555 项，549 通过，0 失败，6 项平台/权限跳过**，测试耗时 14.39 秒。新增 18 项回归，包含同 scope 待刷新可读、跨 scope 隔离、刷新失败保留旧摘要、冷库字段补齐且不清硬 stale、近期回复继承待更新依赖、阶段间 freshness 变化及最坏标签长度 token 预留、撤权/遗忘/硬失效仍阻断、事务内发布避让四种在线状态、过期读者不阻塞、无成本 defer/checkpoint/知识写复用及等待期间新事实的 CAS 重算。

首轮聚焦测试 143 项中 5 项新增银行发布测试失败，原因是测试插入 ReplyRecord 使用了 metadata guard；改为正确 content guard 后完整套件通过，未放松生产内容写屏障。末次完整测试还覆盖了 freshness 标签变长的保守预算预留。`git diff --check` 退出 0，仅有现存 LF/CRLF 提示。未调用真实模型、未发送真实 QQ 消息、未手改线上控制库或自动重启宿主；当前运行实例是否已重载此构建尚未验证。[当前管线的兼容边界](pipelines.md#入站确认与封存)。

## 历史完整结果 / goal round 14

**pnpm run test（含tsc build）退出0：513项，507通过，0失败，6跳过，总耗时11.20秒。**

6项跳过是当前 Windows 的 POSIX 权限分支/缺少 symlink 创建权限；junction、硬链接、现有 sidecar、真实双进程锁等对应可执行测试已运行。Windows owner-only DACL 仍是部署前提，不是测试认证。

实际覆盖包含：

- 聚合提交、故障隔离、删除日志优先、闭包全输入、授权屏障、unknown不重放、单调迟到确认及经验入队。
- 五独立槽位、原始快照/预算、取消、同槽一次修复、引用/实体/时间、派生 dirty/CAS、重试/lease/fence 和生命周期。
- 原生 SQLite 冷持久化、全批删除回滚/未知状态隔离、并发连接与**两个真实子进程**的排他/优雅释放/强杀后重新获取；外来应用数据库和未知版本原样拒绝。
- 真实Cordis根volatile默认值、默认禁用加载/卸载、缺依赖时明确等待且无业务效果、状态不含token/目录；Host controller重建、迟到资源关闭、关闭不确定时拒绝第二owner。
- 同一 Host controller 配置重建期间共享 ProviderQuota，旧 session.stop 不清零借用计数。
- **真实发布版 dsh-knowledge0.5.2 公共 API**：独立子进程内显式 DSH_HOME、cache、chunks 路径，与当前Host同版本的临时公共JSON backend/DomainFacility、SQLite chunks及仅内存注册的Web route port；没有启动 HTTP 服务。创建/完整读取原文及 chunk、关闭重开、插件 adapter proactive-off bank/canonical write/精确对账/授权读/删除、再次重开确认删除，均实际通过。验证了不是 MemoryStore 回退。未访问库私有 store/db 字段。

- **完整隔离Native管线**：真实Cordis依赖callback、插件SQLite control/ledger、真实WS loopback网关、fake LLM五槽和真实knowledge一起执行入站→router/reply→字面text确认发送→raw/成功experience持久化；两次资源工厂冷重开不补发、不重跑模型。随后通过实际ctx.plugin(Native entry, enabled config)完成root Volatile/依赖注入/控制器连接、公开status ready、卸载、WS关闭、backend撤销及真实owner重新获取，借用knowledge保持可用。该阶段未投递新消息/增加模型调用，WS mock不是当前GUI替代服务，也不是真实QQ发送。
- **撤权审计**：B已观察而C先于审计微任务重新允许时，B捕获的旧epoch仍先写ledger；多来源和同revision不同对象都受测。session.stop排空审计；真实Native ledger被外部测试连接锁住时，关闭返回错误、控制库隔离并保持owner，新的owner请求返回busy。强引用防止GC意外释放隔离锁。
- **根配置交接**：12项回归覆盖工厂已读取B却尚无Session、旧库已关但owner未释的B→C、每store游标/ACK、64策略/1MiB/8store边界、不可变WeakRef缓存与可变配置拒绝缓存。真实Native backend.close后注入B→C，确认最终关闭拒绝、owner busy且零新发送/模型；不是只验证fake close port。[边界](configuration-observations.md)不承诺离线未观察历史。
- **独立向量修复**：20项runner故障测试和7项adapter边界测试覆盖原始SDK结算、独立持久attempt、timeout/stop/cold unknown不重发、迟到元数据、遗忘purged阻断/闭包不缩减/结算不可伪造；真实公共rechunk在provider=none隔离服务通过，不宣称真实向量供应商成功。[协议与兼容差异](embedding-repair.md)另记。
- **离线包结构**：新增严格tar路径/校验和/exports/icon/locale/依赖/私密文件扫描器及无凭据配置示例，2项基础与对抗测试通过。开发候选已真实pack并通过195文件/589159字节归档检查，真实独立home/profile完成安装、配置合成、默认禁用挂载、卸载。最终0.1.0另用同一工具核验，其SHA256/内容清单以外置JSON/校验文件为准，不在包内循环嵌入自身hash。
- **原生socket**：真实ws默认适配器的Bearer/login、未认证事件丢弃、固定成员no_cache、字面CQ不执行、echo确认、ping/pong、错误身份阻断/关闭均通过。

knowledge冷恢复包含正常关闭，不等于完成所有知识写入ACK后强杀/丢电矩阵。未观察到的离线配置历史及startup/teardown间隙仍需明确审计边界。

## 实际发现与修正

- 第一轮 tsc：ws.ping 的 mask/callback 端口差异、只读闭包投影、UUID默认参数收窄、测试空数组断言收窄、SDK接口差异；补充 Cosmokit直接peer使声明可移植。
- 首次完整套件：441项中408通过/28失败/5跳过。新建空 owner DB 的 BEGIN EXCLUSIVE 会生成自身 journal，原 sidecar 防护因此拒绝；修为先确认专用空 schema/header，在短事务持久初始化 DSOW/version1，再持有无写长事务。没有放开对未知 sidecar/外来 DB 的拒绝。
- 匿名事件整个 JSON 的数字子串断言误撞 UNIX 时间戳，改为验证身份投影；匿名 gateway user_id 不再当真实 QQ 或 self 身份。闭包比较保持完整集合而不要求插入顺序；重新允许 epoch 只要求不复用旧值，并确认后续不被旧删除水位覆盖。
- 召回授权曾反复解析全目录，130候选用例约202秒；元数据-only、不可变状态身份/证明到期约束的缓存与精确依赖目录后，独立测试约1.60秒，最新并行全套约3.52秒。每次仍检查 config/fiber/owner/proof/当前输入及待删除闭包，不缓存正文/词法特征。不是2万条库的性能承诺。
- 实际 knowledge 对 lexical-only 完整文档可给出 pending 状态；adapter在验证完整正文后按有效 provider=none 标为 not_requested，不虚构向量任务/成功。

## 依赖和兼容边界

pnpm peers check 退出1：knowledge固定 onnxruntime-node1.21.0，其范围依赖解析到ppu-paddle-ocr6.6.1（可选peer要求^1.23.2）。没有升级/覆盖第三方依赖。文本路径实测通过；不证明OCR/native-model路径兼容。

Host源码SDK和npm发布SDK同为0.2.1-rc.3，部分接口不同（公共KvUnit批删除、StorageErrorCode等）。额外原子批量/unknown-state是本插件自己的显式扩展。实际knowledge descriptor版本0、默认single，也已在集成测试核验。版本号不代替真实API检查。

knowledge即使显式chunkStorePath也会探测DSH_HOME下旧文件，启动还扫描本地模型目录。因此测试必须在子进程动态导入之前隔离DSH_HOME及显式cache/chunks，不能只改一个数据库路径。

## SnowLuma 实际只读连接 / P7子集

用户提供安装位置和控制台5099后，只读核验SnowLuma2.1.1配置，定位forward WS3001。探测器从指定私有文件在内存读取Bearer，15秒实际探测退出0：ready/OK、身份verified且与预期一致，收到1个meta_event，群/私聊消息0。具体QQ及凭据不写入分发文档。探测结束已关闭连接，没有QQ发送、模型/知识处理或正文保存。[探测文档](snowluma.md)记录命令及边界。8项隔离mock回归另外验证身份错误/拒绝、deadline、掉线、取消、哨兵零泄露和仅登录action。

## 支持边界与未运行的额外验收

1. 从未被插件观察的离线配置历史、根/进程在未提交观察后丢失，不是已持久审计；Volatile.get不能还原该历史。具体见[根观察日志](configuration-observations.md)。
2. 原生owner强杀/真实ledger busy及mock逐点故障均有证据，但不宣称完成所有物理丢电排列或真实供应商远端取消。整体旧备份回滚不支持安全开放。
3. 全库枚举耗时/大库吞吐未认证；供应商内存窗口跨整个plugin/dependency scope或进程不连续。任务累计成本持久保持。
4. OCR/native推理peer冲突未覆盖；Windows DACL由部署者外部验证；图标/设置表单浏览器渲染未验证，资源文件检查不替代视觉结果。

ACTIVATION_VERIFIED现为true，开发硬拒绝已解除且实际Native入口受测；配置仍默认disabled，只有显式身份/允许列表/目录与注册模型通过才开放业务。当前profile没有安装/启用。P7仅SnowLuma只读身份/事件子集已授权执行；真实QQ发送、真实模型与embedding/rerank未授权、未执行。
