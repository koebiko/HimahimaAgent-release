# M5 / M6 / M7 可执行验收套件

H0–H6 另有[一包一项功能验收](HARDENING.md)：`node cairn-fork/scripts/test-harness-hardening.js`，共七个顶层测试，支持单包执行。该入口不改变原 M4–M7 验收或真服证据门槛。

M4 新增的[功能测试与实施计划](../../../../docs/superpowers/plans/2026-11-16-m4-context-compiler.md)使用同一入口：`node cairn-fork/scripts/test-task-engine-acceptance.js --offline M4`。覆盖 M4-F01–F09，包括三类投影、资源归属、TTL、语义指纹、失效事件、完整消息预算、重新观察屏障与真实 M5 协作。测试夹具在 `m4-fixture.js`；预期生产接口为 `context/index.js` 的 `createContextCompiler`，支持 `TASK_ENGINE_M4_SUBJECT` 薄适配。M4 不加入原默认三包，六局历史证据门槛也不自动证明 M4 完整接入。

范围：[模块计划](../../../../docs/project/task-engine-modular-delivery-2026-11-15.md)中的 M5/M6/M7。完整场景设计见[验收设计](../../../../docs/project/task-engine-m5-m6-m7-acceptance-2026-11-15.md)。本目录不实现生产能力，不修改远端队列。

## 运行

从仓库根目录运行：

```powershell
# 三包离线验收；无网络、无模型/游戏启动。
node cairn-fork/scripts/test-task-engine-acceptance.js --offline

# 只检验一个包。
node cairn-fork/scripts/test-task-engine-acceptance.js --offline M5
node cairn-fork/scripts/test-task-engine-acceptance.js --offline M6
node cairn-fork/scripts/test-task-engine-acceptance.js --offline M7

# 完整验收：先跑模块测试，再读取已经完成的六次真服原始证据。
node cairn-fork/scripts/test-task-engine-acceptance.js --live-evidence path/to/manifest.json
```

默认不加 `--offline` 就要求真服证据；缺少 manifest 会失败，不会自动跳过。以上命令均不启动真服任务。入口自动设置 UV/V8 单工作线程，使用现有资源锁、单核低优先级调度和串行测试。沙箱若阻止低优先级/CPU 调度，需要按运行环境的权限机制执行，不能关闭项目资源约束。

测试预加载网络禁止装置，拦截 fetch/http/https/socket 连接；模型/API 通过传输替身提供，不读取 `.env`。它是防止意外调用的约束，不是针对恶意代码的沙箱。

缺生产模块、缺导出或上游不兼容均明确失败。不会 skip/TODO，不向生产代码加测试开关，不以“接口不存在所以用旧版替代”通过。

## 覆盖与判定

| 包 | 行为用例族 | 覆盖内容 |
|---|---:|---|
| M5 | C01–C14 | 三套上下文与提示词；触发条件逐项否定；安全/预算门禁；同周期仲裁；语义去重；输出约束；回复过期；持久预算；超时取消；补充观察；上下文校验 |
| M6 | C01–C13 | 任意新方法；缺能力/技能/声明状态拒绝；注册原子性；总量/增量；预留/加工；多方法；依赖环；非消耗工具；设施绑定；真实分发与回执；阶段传递能力；溢出；三种数量适配 |
| M7 | C01–C14 | 标准回执；跨实例串行；安全/停止；效果核验；部分完成；截止传递；中途取消；停止未确认；丢回执；超时；持久意图；危险中断；恢复与 no-effect 对账 |

41 个行为用例族包含参数变体；只有生产入口存在后才会执行其嵌套用例。入口检查失败时，不能把这些尚未执行的深层用例算作已验证。另有真实配方/截止包装器的基础检查和 M0 样例合法性检查。

离线绿色只表示模块合同通过。完整交付还要求六个串行真服场景、独立裁判与原始证据匹配当前代码；并审查适配器只是委托。有限测试不证明对所有世界和模型输出都正确，也不代表覆盖 99 项技能。

## 给实现队友：验收端口

下列是本套件的**验收适配接口**，不是声称现有源码已经导出这些 API。实现者可以直接导出，也可以写薄适配文件委托给正式实现。薄适配只负责参数/结构转换，不得实现新的判定、规划、锁、恢复逻辑来绕过生产模块。

默认加载：

| 包 | 默认模块 | 导出 |
|---|---|---|
| M5 | `src/competition/task-engine/decision/index.js` | `createDecisionCoordinator(options)` |
| M6 | `src/competition/task-engine/registry/index.js` | `createMethodRegistry()` |
| M7 | `src/competition/task-engine/executor.js` | `createExecutionBoundary(options)` |

如实际路径或函数签名不同，设置 `TASK_ENGINE_M5_SUBJECT`、`TASK_ENGINE_M6_SUBJECT`、`TASK_ENGINE_M7_SUBJECT` 为薄适配文件的绝对路径。不要修改已有 M0 schema 以迎合测试；协议变更先由 M0 版本化协调。

### M5

`createDecisionCoordinator(options)` 返回 `evaluate({cycleId, signals, signal?})`。

options 的传输/存储边界：

- `now()`、`requestTimeoutMs`。
- `readState()` → `{now,safe,idle,stopped,reconcileRequired,planRevision,factRevision,eventSequence,semanticKey,budget}`。`semanticKey` 是相关事实的稳定投影，由真实上游计算；测试人为改变它模拟相关新事实。
- `buildContext(kind)` → M0 `DecisionContext`。测试提供固定投影；完整验收必须接真实 M4。
- `consumeModelCall(request)`：持久消耗预算，必须先于实际发送。失败要显式返回 blocked/infra_error 或抛错，不能继续请求。
- `model.complete({messages,context,signal,timeoutMs})` → 原始 JSON 文本。所有实际发送和 SDK 重试都计预算。
- `applyDecision(decision,context)`：仅提交已经核验的选择/观察/blocked/end；真正修改执行计划由正式协调器完成。blocked/end 是记录决策，不是执行生产动作。

signals 的三个分支由 `helpers.js:triggers()` 明确列出，分别表示阶段路线缺失、已核验异常、宏观调度事件。单个布尔值是测试输入视图，不允许在正式适配器中把它固定成 true；应委托给正式触发器的事实判定。

状态允许返回结构化拒绝，不要求统一成功返回值；用例主要核对实际发送、消耗、输入和提交效果。候选/版本必须符合 M0。只因无关观察版本变化，不应丢弃仍有效决策；相关状态变了则不得提交。

### M6

`createMethodRegistry()` 返回：

- `registerCapability(CapabilitySpec)`、`registerMethod(MethodSpec)`、`registerStage(StageSpec)`。
- `registerSkill({id,execute})`：绑定真正可调用后端，不是仅登记元数据。
- `resolve(request)` → `{status,reason?,steps}`，不产生外部副作用。
- `checkSupport({stageId,methodId})` → `{status,missingCapabilities}`，检查选中阶段到方法到技能的传递支持。
- `dispatch({methodId,executions,intent,deadlineAt,signal,inventory?})` → M0 ExecutionReceipt。

`resolve` request：

```text
target: {item, quantity, mode: total | incremental}
inventory: item → 当前数量
otherReservations: item → 其他 owner 占用数量
inProcess: item → 本任务可核验的在制品预期产量
facilities: [{type,bindingId,verified}]
sourceConstraints: M0 来源限制
maxDependencyDepth: 正整数
```

这是验收视图，正式适配器从 M3 的受信任查询转换；不能在生产中把缺字段的观察当 verified。库存、预留、在制品不重复计数。

status 语义：可执行 ready、已满足 satisfied、等待已有加工 waiting、缺前置 blocked、缺能力 unsupported。ready 的 steps 按前置顺序，每项为 `{methodId,executions,inputs,outputs}`；数量是该步本次总量，非消耗工具不乘执行次数。

技能 `execute` 接收原控制参数、规范化 executions 以及按 `MethodSpec.quantitySemantics` 计算的 `quantity`：执行次数、产出增量或当前库存＋增量。无效目标/溢出/非法回执须抛合同错误，不能静默截断。方法目录和规划核心不能写死测试物品名称。

### M7

`createExecutionBoundary(options)` 返回：

- `execute({intent,deadlineAt,signal?})` → M0 ExecutionReceipt。
- `interrupt({reason})`：中止当前动作并有界 stop，reason 为 danger/cancelled 等。
- `reconcile({operationId,deadlineAt})` → 以新公开观察产生的 M0 回执；明确未生效时 recovery=retry_allowed，未知保持 reconcile_required。

options：

- `laneKey`：真实世界/API 操作通道的稳定标识。同通道多个 wrapper 实例仍只允许一个活动操作。
- `now()`、`apiTimeoutMs`、`cleanupTimeoutMs`、`readState()`。
- `persistIntent(intent)`：委托 M2 落盘，不能落盘失败仍执行。
- `perform(intent,{signal,timeoutMs,deadlineAt})`：实际技能/API 后端。
- `verifyEffect(intent)` → `{known,satisfied,evidenceIds}`：委托真实公开观察，不能来自模型或后端一句 ok。
- `stop({signal,timeoutMs})`：独立有界清理，不复用已中止的动作信号。
- `restoreUnresolved?: OperationIntent[]`：从 M2 恢复待对账意图；不得因新建实例丢掉阻塞。

M7 不直接写资源账本；返回的回执/effects 由正式协调器统一提交。这里的状态读写 callback 是测试外部边界，不能用适配文件重新实现一套执行器。

## 完整验收的真服证据

`live-evidence.test.js` 只读取已存在的材料。六次场景 L1–L6 的布景、预算和判据见设计文档；本轮没有实现或运行它们的自动布景/采集器。缺少材料，完整命令必须失败。

manifest 形状：

```text
{
  schemaVersion: 1,
  codeSha: 当前生产源码 captureCode 的 SHA256,
  commit: 当前仓库完整 commit,
  runs: [
    {id: L1, report: {path,sha256}, journal: {path,sha256}, observer: {path,sha256}},
    ...按 L1 到 L6 排列，共六项
  ]
}
```

路径相对 manifest，SHA 是实际文件字节的摘要（压缩文件按压缩字节）。report 使用现有 benchmark 原始 JSON/JSON.gz，要求独立裁判 success、准备成功、源码运行期间不变，六局串行且代码一致；脚本还使用项目现有 `captureCode` 比较本地当前生产代码，旧版成功报告不能替代新版证据。

worker journal 使用项目 JSONL/JSONL.gz，需将以下审计字段接入真实生产路径：

- `controller_config.modules`：实际接入包，如 M5/M6/M7。
- `model_request` 保留真实 body（messages/model）、已验证 `context`；`decision_applied` 包含 contextId 和通过 M0 的 decision。
- `method_selected` 与 `skill_start` 用 operationId/methodId 关联。
- L3 的 `node_blocked → recovery_exhausted → model_request`，顺序可核对。

独立场景观察器输出 JSON：`{schemaVersion:1,origin:'independent_fixture',runId,events,cleanupTimeoutMs}`。event 必须带单调 atMs，不接收 `passed:true` 自证字段作为判据：

- L3/L4：`goal_progress` 带 afterContextId、正 delta，由观察器核实模型决策之后的实际进展。
- L5：每批的 `transport_forward{batch,forwarded}`、`worker_restarted{batch}`、`batch_balance{batch,expectedUnits,loadedUnits,takenUnits,finalInputUnits}`；分别覆盖回执丢失和请求未送达两类故障。
- L6：`interrupted{reason}`、`idle_confirmed{reason}`、`action_dispatch`，核验危险/取消后清理有界且未确认空闲前没有新动作。

这些 observer 记录必须来自独立布景/传输装置和真实服务端观察，不能由 agent 摘要代写。哈希能防文件被意外修改，不能认证恶意伪造；最终交接仍需核对采集器来源和对应公开 API 原始证据。完整通过的含义是冻结范围中的软件与场景验收完成，不是数学上的全状态正确性证明。

## 当前运行记录

本套件的初次离线执行已验证 M0 fixture 和已有配方/有界客户端基础检查能运行；M5/M6 缺少正式模块、M7 缺少 createExecutionBoundary，模块验收停在入口检查。深层行为用例尚未执行，不计为通过。本页不填入尚未发生的真服结果。
