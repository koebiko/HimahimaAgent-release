# 实验记录：训练样本与缺陷分析

新局使用版本3事件日志；旧实验保持原样，缺失的输入或回执不补造。本轮只补齐记录，不复用常驻服务、不扩大模型采集规模。

## 每局产物

- `runtime/<run-id>/model-io.jsonl.gz`：worker记录，包含模型完整请求/响应、决策前观察、上下文历史保留/裁剪数量、API客户端请求/响应/错误、Cairn计划与技能展开、自动恢复/危险抢占、技能边界的记忆前后状态和实际配置。
- `runtime/<run-id>/environment.jsonl.gz`：父进程记录，包含部署命令及读回、完整网关请求/服务端响应/错误、裁判观察与证据、停止后的读回、中断补记、最终结果。父进程读回与模型实际看见的观察分开记录。
- `reports/<batch-id>/<run-id>.json.gz`：汇总、耗时、逐次判定、代码及产物引用、终止类型和稀疏任务奖励。
- `artifacts/code/<hash>.json.gz`：当时实际源码与锁文件，含未提交修改。
- `artifacts/initial-worlds/<world-hash>.world.jsonl.gz`：场景部署完成后的初始世界，按内容寻址；可恢复为独立目录，再校验世界哈希。每个文件也含SHA-256。
- `runtime/<run-id>/<level-name>/`：结束后的世界继续保留。原有程序依赖仍共享，不写入世界归档。

运行中JSONL逐条追加，结束后压缩。若清理/归档失败，原始JSONL保留，报告标记相关错误；不能把失败或未知伪装成完整成功轨迹。配置过滤API key、口令、认证令牌及URL认证/查询部分；不归档整个.env，也不记录HTTP认证头。

## 关联与时间

两个流均带`runId`、`serverId`、`streamId`、`eventId`、`sequence`、UTC时间、相对于本局准备开始的`atMs`；运行期父进程事件另有相对于任务计时开始的`taskMs`。事件顺序以各自sequence为准，跨流通过编号关联，不能仅靠毫秒相近认定因果。

关联链为：`decisionId → modelCallId → actionId / planId → skillId → clientRequestId → requestId`。API直接控制模式有actionId；Cairn的高层技能用skillId，嵌套技能另带parentSkillId。网关requestId是父进程分配的真实请求编号，保留客户端关联字段。恢复动作可以发生在新规划前，因此不要求每个技能都有模型调用。

原始模型请求在发送前写入；模型响应原文与提供方usage/finish_reason同存。若提供方没有返回logprobs或推理内容，不补造。API错误保留错误类别、代码和服务端安全details，不记录可能带认证信息的任意异常文本。

Cairn运行代码只增加可选trace钩子和关联头；未启用时沿用原调用路径。每次技能边界记录运行时状态，Map/Set有显式类型表示。规划修复的实际模型调用包含plannerLabel和repairAttempt。API基线记录历史总数、保留数与丢弃数；实际完整提示仍以model_request.body.messages为准。

## 裁判提前终止

成功后先隔离新动作、停止worker，并读取其已经写入的日志。父进程为未闭合的决策、模型调用、技能、客户端调用和动作写入`execution_interrupted`，引用原始开始事件。它表示中断原因已知，不表示动作实际完成或失败，也不等价于伪造action_end。

网关独立保存真正返回的服务端结果，包括隔离后的返回。关闭时仍未返回的请求写入api_unresolved，明确结果未知；关闭封口后不再追加到已归档日志。裁判的成功/失败证据与这些执行结果分别保留。停止后读回标记cleanup_readback_not_scored，不能用超时后的状态补成绩。

## 起始世界与恢复

在场景部署、初始条件校验并冻结tick后，执行save-off、save-all flush，流式归档世界，前后核对世界哈希，再恢复save-on。初始记录包含完整场景说明、部署命令、玩家读回、校验项、世界引用和恢复说明；生效的server.properties另有去密记录。

初始世界哈希范围为deployed-world-excluding-session-lock-v1：仅排除世界根目录session.lock，这是Windows服务端独占的进程锁，恢复后由新服务端重建；其他玩家、实体、区块和level数据均保留。

`save-all flush`是同步强制存档，负载下可能超过RCON默认8秒命令超时；准备阶段对该命令单独使用60秒超时（save-on用15秒），否则超时会关闭RCON连接并使后续命令报rcon_not_connected。

恢复工具为`src/initial-world.js`的`restoreInitialWorld(archive, newDirectory, expectedHash)`。只允许创建新目录，不覆盖活跃世界；逐文件校验再验证总世界哈希。恢复后仍需启动相同版本服务端、创建新会话并核对起始条件。云端模型输出、运行时随机数、实体时序和网络调度不能保证逐位复现。

## 终止、奖励与训练使用

最终报告及episode_end区分outcome、reason、terminated、truncated、interrupted和cleanupError。稀疏奖励定义为`benchmark_success_binary_v1`：有效成功为1，有效未成功为0；设施错误、起点无效、不支持和证据不足为null。每次裁判观察保存阶段谓词和证据引用，可离线重新设计奖励，当前奖励不是八小时比赛的成就分数。

`validForTraining`仅是实验层面的候选筛选标记，不代表每个模型输出或动作都正确。归因默认unreviewed，不自动把失败算作模型问题。监督微调仍要选择和审查样本；偏好训练仍需同条件候选和偏好判断；选定算法需要的行为策略概率等应另行采集。观测是API可见状态，不是每tick的全世界真值。

数据可用于定位：模型在已提供观察下的决策、harness对计划的展开及干预、API请求结果、裁判证据，以及中断发生在哪一层。凭单局不能判断稳定成功率或证明某个模块导致失败，仍需同起点对照与足够多的成功/失败轨迹。训练集和保留评测集按种子/布局/任务变体分开。

## 真服验证（2026-11-14）

离线22项focused测试通过（recording/core/gateway/fixtures/Cairn adapter）。两局真实模型运行（deepseek-2/deepseek-flash，temperature=0.2、max_tokens=1024、reasoning_effort=low）覆盖两条收尾路径：

- 正常结束局 `reports/f7d8909c-2cee-4f4c-8049-1d51e123b398/e15fcb8f-d294-42a9-bb1c-fda911844e6f.json.gz`：2次调用上限内模型选择equip+move_to未攻击，outcome=agent_error、reward=0、validForTraining=true。worker正常写worker_end，quality.workerEnded=true、pending=[]。完整关联：decision-1→model-1→action-1(equip)→api:11；decision-2→model-2→action-2(move_to)→api:17。这是一条可用于策略缺陷分析的真实失败轨迹。
- 裁判中断局 `reports/e3513af0-cc8e-48aa-94c5-c977aca92ba8/12b23958-caea-4c7a-8b78-37cfd4736593.json.gz`：outcome=success、completedAtMs≈9.94s、reward=1。模型decision-2→model-2→attack(action-2)进行中被裁判停止，worker日志停在action_start:attack/client_request:attack而无action_end；父进程补记3条execution_interrupted（decision-2、action-2、client-8），均带decisionId/modelCallId/actionId/clientRequestId与startedEventId，status=interrupted_by_evaluator、reason=success，不伪造结果。成功由独立服务端target_killed证据判定。quality.workerEnded=false、pending=3、parseErrors=0。

初始世界归档经真实数据离线恢复验证：`restoreInitialWorld`恢复667e209d…世界，哈希逐字节一致，session.lock正确缺席，region/entities/playerdata等子目录齐全。归档32文件、原始6.06MB→压缩731KB。

中断局数据量：报告6,381字节，environment日志压缩12,371字节，worker日志压缩4,858字节，整局runtime约6.09MB（含结束世界，无每局依赖副本）。运行前后代码哈希一致。

准备阶段耗时仍由Java冷启动主导（serverStartToRcon约74s）；本轮未做服务复用。验证期间观察到的偶发API握手request_failed与机器负载相关，未改动共享waitReady逻辑。
