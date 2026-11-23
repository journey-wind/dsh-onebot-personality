# 派生、调度与运行时生命周期（开发源码）

已编写[派生刷新](../src/memory/derived.ts)、[供应商配额](../src/runtime/quota.ts)、[worker loop](../src/runtime/worker-loop.ts)、[维护 lane](../src/runtime/maintenance.ts)和[运行时组合](../src/runtime/session.ts)，并补充 mock/故障测试。现已实际构建/执行，原生 Cordis 默认禁用入口及控制器也已测试；完整结果见[验证记录](verification.md)。**默认仍禁用，不是当前profile已启用服务；真实QQ发送/模型需另行授权，不能把隔离测试当已部署。**

## 轮次封存与后台留存

- 新入口不另建入站 retain 或逐分段 experience 任务。Outbox 确认成功后，在原回执窗口结束或结果明确时按主 `replyId` 封存，保存实际输入和成功分段顺序；封存和建一个 `round-retain` 任务共享原轮次的容量槽。失败、未确认、窗外回执均不能补成成功分段，不重发 `unknown`。
- 冷重启从持久暂存恢复轮次原始输入和已确认分段，不恢复发送。未封存轮次先等本次启动的第一次身份握手；成功且同一身份仍可用时按当前配置、来源、成员和遗忘记录重新授权。首次握手失败、身份已失效或无法获当前授权时跳过封存，不挪用后来的重连延长机会。已封存任务也必须获当前授权才能读取或派发模型。
- 后台用原快照 retain 槽提取，随后逐事件与同 bank、同会话候选归并；不做混合批次优化，不建新固定模板。实际反馈反思才用原快照 reflect 槽，定向读取当前获权的事件。实质事件更新会持久记录受影响观点的刷新请求；队列有容量时再调度独立 `opinion-refresh` 任务，用原快照 retain 槽和固定宿主表达依据重判。旧任务仍可按原固定模板处理。
- 所有实际模型输入的来源及传递依赖先纳入任务，补充输入只能增加依赖。输出先 checkpoint，普通重试与冷恢复复用结果；重算仍共享原任务累计调用上限。授权失效或租约失效均不能保存新正文。详见[轮次与观点管线](pipelines.md)。

## 本地配额

ProviderQuota 只计本插件向已注册 provider ID 的调用预留，不存正文、凭据、URL或模型输出。注册/解析由上游路由核验，不能传模型自选 endpoint。

按请求次数滚动计数（60 秒）：online 配置作为合并上限；retain 另受自身配置与合并上限一半（向下取整）的较小值约束，给在线保留容量。修改限额或 model 不清零旧窗口；临时不足返回容纳一次请求的可再试时刻。合并上限为 1 时，不接受后台请求。模型上下文检查与请求限流相互独立，不使用本地 Token 配额。

`admitCall` 在后台任务持久记录调用之前。等待准入经 `queue.defer` 重新调度，不消耗失败重试次数或累计调用额度；真正派发前由 `reserveCall` 核验租约并持久计数，格式修复也计一次。

Native Host controller 的配置重建会借用同一个 ProviderQuota，session.stop 不关闭/清零借用计数，已由跨两次 session 的实测验证。它仍不是供应商账单、跨进程/别名或其它插件的全局限流；整个插件/dependency scope 重建或进程重启的内存窗口不保证连续，需要跨重启严格计账时须另加持久预算。任务自身累计调用次数保存在控制库，不因重试或重新调度清零。

## Worker loop

- 显式 start 才调度；同 bot/人格/会话只占一个在线槽，持有到完整 Outbox completion，跨会话用在线并发池。新任务先等同一群聊/私聊静默 `budgets.newMessageWaitMs`（默认5秒），新入站消息重新计时；等待不占在线槽，最迟在静默到期后的下一个调度 tick 启动。原在线绝对截止时间不延长。
- 不重放 generating/prepared/sending；过期 pending 交在线管线取消。后台池独立；在线有压力时暂停新 retain 领取，原快照并发与同 bank 派生串行仍由持久队列核对。
- 默认120秒 lease、30秒 heartbeat。旧 lease/owner 回包不能保存正文；已失效但未结算的外部工作仍占本地槽，不伪称取消。
- 只管理自己的 timer 和 promise；enqueue/维护独立退避，不消耗 retain 模型重试。停止不等待可能永不返回的供应商请求。

## RuntimeSession 组合与所有权

构造只创建惰性组件；显式 start 才核对状态并启动已配置的客户端/调度。禁用配置不启动连接、模型或 worker timer。当前 Cordis 公共 Volatile 只有同步 get，返回递归只读配置快照本身，没有公开 version/subscribe/precommit；不能虚构同步通知。组合层现以快照对象身份及 boot-unique revision 作为每次敏感操作的即时拉取条件，同时检查公开 fiber 活性。通知只作可选清理提示，poll/postevent 不能授权读取、模型或发送。

启动会重新核对当前来源，即使 bootstrap-local revision 字符串恰与旧控制库相同，也不能跳过撤权。已变更/移除的来源先ledger阻断，再开放任何后台工作。对已观察到的B撤权，会在abort处理前同步捕获当时epoch，排队仅撤权审计；即使最新配置已变成C，superseded也不取消该审计、不授予权限。stop排空所有已排审计后才允许释放owner。

停止信号同时覆盖 Online、Retain、Derived 及 Outbox 的 live guard。外部停止、配置变化或 loop 自身故障均先同步 fence，再完成一次幂等 session.stop：

1. abort root、停止新任务/配额、dispose 本 session 工厂创建的客户端；
2. 清除本 session 配置订阅和 loop timer；
3. BankCoordinator 取消全部本地 deadline timer 并拒绝本地等待者，但保留真实外部操作观测；在控制库持久标 unknown/需对账；
4. 排空已观察撤权的本地ledger审计；失败则保持owner隔离且强引用，不能靠GC解锁。此本地收敛不同于无取消能力的远端写，后者不无限等待，也不承诺撤回已提交QQ/模型数据。

组合器**不关闭注入的 repository、owner/domain handles 或 Host LLM/knowledge 服务**。Host bootstrap 必须先 await session.stop，再关闭自己拥有的存储/锁，并保留 ledger；不能误关共享服务。

内部管理方法：getStatus、retryRetain、forgetBySource、forgetByAuthor（须明确 botId/personalityId/qqId）及 getForgetStatus。不是 QQ 命令，不自动注册成模型 Tool。遗忘返回 durable 逻辑阻断状态，不承诺立即物理 purged。

状态只返回连接/队列/银行/向量失败/unknown 数量和固定错误码；协议拒绝事件数与 ingress 丢弃数不是去重后的实际消息总数。正向 WS 不提供重放保证，断线损失仍可能未知。

## 维护与未完成验收

每次维护限制全局删除尝试数（包括多个 bank），剩余 docIds 持久保留，分批未完不加失败次数、不提前 purged。原始完整 owned-bank integrity 枚举仍会扫描全库；该限制**不等于枚举耗时/读取次数上限**，容量和性能须实测。

[独立向量修复](embedding-repair.md)已接入公开rechunk及原始SDK结算追踪，unknown参与purged阻断，不重跑正文追加；缺少公开能力明确unsupported，文本词法仍可用。真实向量供应商未授权验证。

已新增[私有 SQLite 后端](owned-storage.md)、公开独立 DomainFacility 的资源工厂与直接快照 reader 源码。原连字符 domain IDs 不符合 SDK UNIT_NAME_RE，已改成下划线名称；之前从未部署，不自动迁移任何旧文件。Host effect/controller 挂载源码、类型/构建、原生 SQLite/双进程排他及强杀后释放、隔离真实 knowledge 文本冷恢复已完成对应测试。完整隔离Native DI、[根级观察交接](configuration-observations.md)、真实close-tail owner保持及Native entry启用/卸载已验证。预构建开发候选及隔离安装流程已通过，最终清单另附；全部物理丢电排列及离线未观察历史不在支持声明内。[当前入口](../src/index.ts)已解除开发硬拒绝但默认disabled，未安装当前profile、未启动替代Web服务。另已授权进行SnowLuma只读登录/元事件探测；没有真实QQ发送或模型调用。
