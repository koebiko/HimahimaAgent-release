# Harness 独立基准的外部任务集与起始条件调研

日期：2026-11-13  
范围：只讨论怎样构造任务与每局起点、怎样验证进度，以及怎样把组件效果归因给 harness。外部资料作为设计参照，不代表本项目运行成绩。

## 结论摘要

1. 难度不宜只用“链长”标注。MCU 的 Simple/Hard 是资源与干扰对照；MineExplorer 用隐含依赖/能力复杂度；MC-EvoBench 同时设长链与短探针；MirrorCraft 的任务是 Iron Armor、Diamond、Enchantment 三条目标路线，靠阶段深度和动作上限形成梯度。
2. 最适合驾驭组件诊断的是同一目标的不同检查点起跑：全链冷启动测端到端；配给前置物的 warm start 测中后段闭环。每个起点必须冻结确切背包、位置、世界状态、计分状态与可见信息。
3. 最接近“阶段切片”的公开先例是 MC-EvoBench 的 capability chain + probe families，以及 MineDojo 在同类目标上枚举初始库存/世界条件。未发现这些基准明确把同一条 advancement 链作为冷启动和多个中途状态组成一个成套 harness 评测。
4. 赛事 advancement 应作为首要成功真值；背包谓词只验证目标物品，里程碑/依赖图进度用于诊断，不能冒充 advancement 分数。
5. harness 消融用固定模型、相同技能覆盖、配对起点和配对重复；主比较应为固定墙钟预算的积分/阶段收益，另报动作、API、模型调用、tokens 与延迟。动作数相同不等于推理成本相同。
6. 下文分钟级预算和起始矩阵是本项目自拟起始值，须用规则选择器先校准可完成性；不能把外部任务预算或初赛 8 小时直接套到所有短任务。

## 1. 难度分层：各基准测量的“难”不同

| 基准 | 来源明确报告的层级与依据 | 迁移判断 |
|---|---|---|
| MCU / MCU-Turbo | MCU 原始框架含 3,452 个原子任务；MCU-Turbo 选 80 个原子任务和 20 个组合任务，每个任务 Simple/Hard 两档。仓库将 Simple 定义为必要资源预给、环境清晰；Hard 则资源有限并加入天气/夜晚、额外生物或散落物等干扰。任务覆盖战斗、制作、挖掘、建筑等类别。[论文](https://arxiv.org/abs/2310.08367)；[仓库说明](https://github.com/CraftJarvis/MCU) | 难度主轴是资源准备和环境鲁棒性，组合任务再加组合性；不是统一按依赖跳数或真实时长分级。可借“目标相同、起点资源不同”的配对设计。 |
| MineExplorer | 813 个单体实例，任务结构含 1–4 hop 隐含子任务；论文按依赖图上累积能力要求定义连续 difficulty score，并报告 difficulty 增加时 TSR 下降。任务构造弱化 Minecraft 专属知识。数据集实例带场景、最终指令、里程碑/依赖信息，由评测器验证；并非通用生存空背包任务。[论文](https://arxiv.org/html/2605.30931v4)；[代码](https://github.com/meituan-longcat/MineExplorer)；[数据集](https://huggingface.co/datasets/meituan-longcat/MineExplorer) | 分层依据是隐含步骤和需协调的能力，不等价于游戏内 advancement 前置跳数；应用时应把“链深度”和“技能/环境复杂度”分开记录。 |
| MC-EvoBench | V1 为 80 tasks、19 chains、111 states、369 edges。长链测跨多项前置执行，short probes 用来避免长链早期失败遮蔽局部能力；每阶段设 450 environment-step cap。另有 12 个 general profiles 和 3 个 transfer profiles。[论文](https://arxiv.org/html/2610.13829)；[仓库](https://github.com/xzw-ustc/mc-bench-open-source) | 难度不是纯跳数：链长度、节点/边结构、任务域、环境 profile 和预算共同决定。可借“整链分数 + 阶段探针”。 |
| MirrorCraft | 三条 progression objective：Iron Armor、Diamond、Enchantment；按路线 milestone 深度计分。Iron Armor 与 Diamond 预算 50 semantic actions，Enchantment 75；另对四种 agent 做 200-action horizon study，按 100/150/200 动作观察累计成功率。论文指出预算改变时配置排名会变。[论文](https://arxiv.org/html/2607.29218v2) | 分层依据主要是路线要求和目标里程碑，再以语义动作数限时；不是统一难度标签。应给宽、窄两种预算曲线，不能只看单个截点。 |

## 2. 起始条件机制

### 2.1 已核验做法

- **MCU 任务配置与重置**：README 指出每项任务有可执行配置，Simple/Hard 两套 YAML。`run_task.py` 将配置中的 commands 交给 `CommandsCallback`，同时加入 `JudgeResetCallback(600)`，创建 `MinecraftSim`，episode 通过 `env.reset()` 重置。runner 证明了 commands/callback/reset 入口；逐任务怎样预置物品、实体及区块状态应查具体 YAML，不能只由 runner 推断。Simple/Hard 的资源与干扰差异由 README 明确描述。[runner 代码](https://raw.githubusercontent.com/CraftJarvis/MCU/main/MCU_benchmark/run_task.py)；[配置目录](https://github.com/CraftJarvis/MCU/tree/main/MCU_benchmark/task_configs) | 配置化 reset 适合表达 warm start：固定状态模板，改变玩家资源或目标实体。admin commands 只留在离线造场/测试端，正式 agent 不应获得管理员命令。 |
- **MC-EvoBench 状态初始化与连续性**：任务规范将 initialization、world configuration、agent input、evaluation 分开；论文附录含 MineRL 环境配置和 task-chain state continuity，并区分 agent-visible observation 与 evaluator structured evidence。仓库公开任务、profiles、events、verifier、runner；README 说明 scripted/dry-run 使用合成 observation，真实环境需 `environment.kind: minerl`。[论文](https://arxiv.org/html/2610.13829)；[仓库 README](https://github.com/xzw-ustc/mc-bench-open-source) | 可借其把评测者隐藏状态和 agent 可见状态分开；配给物应可观测，服务器 advancement ledger 仅给 evaluator。 |
- **MineExplorer 数据实例**：任务以场景和初始世界状态承载 instruction，附隐式 milestone/依赖，评测器以规则 milestone 和人工轨迹校验。公开数据是逐任务实例，不是通用随机 reset API。具体 seed、inventory 字段是否齐备：**待查**。[论文](https://arxiv.org/html/2605.30931v4)；[数据集](https://huggingface.co/datasets/meituan-longcat/MineExplorer) | 应将完整状态清单作为实例定义，而不只保存任务文本。 |
- **MirrorCraft 世界**：Vanilla/Mirror 成对复制，地形、spawn、资源布置、目标、接口和动作预算匹配；受控 biome 由 world-generation datapack 构造。固定白天、Peaceful、给予 Haste/Speed/Resistance/Strength 与 100 级经验，以缩短采矿、移动、战斗、附魔；Iron Armor/Diamond 50 动作，Enchantment 75。[论文 §3、§4、附录 D/F](https://arxiv.org/html/2607.29218v2) | 这是受控诊断世界，不是赛事生存难度；增益不能照搬为本地赛制。 |
- **MineDojo task reset**：`minedojo.make(task_id=...)` 创建程序化目标；同类生存任务有从零开始与预给武器/食物两种版本。Harvest 任务由目标物品 × 初始库存 × terrain/weather/lighting 条件组合生成，并过滤不可能组合。[官方文档](https://docs.minedojo.org/sections/core_api/sim.html) | 这是“起点矩阵”的直接先例：对同一目标系统改变 inventory 和环境。 |
- **MineRL reset**：官方教程示例 `env.reset()` 将 episode 重置到首个位置并返回 observation；示例任务实例由 `gym.make(env_id)` 选择。[教程](https://minerl.readthedocs.io/en/latest/tutorials/first_agent.html) | seed 注入、任意 inventory 注入和自定义 world 规则依具体环境/版本；不能由基本 reset 示例推断所有环境支持这些功能。 |

### 2.2 warm start 支持情况

MCU 的配给资源 Simple 配置、MineDojo 同目标多初始库存、MC-EvoBench 短探针/阶段验证，是支持中途切片的最接近先例。未发现公开基准明确把同一 advancement 链以空起点及多个中途状态组成成套 harness 协议。**本项目把 warm start 用于阶段诊断，是自拟扩展。**

每个 warm start 应定义状态契约：世界 seed/构建版本；坐标/朝向/昼夜/天气/难度；生命、饥饿、效果；inventory/equipment/XP；实体及血量/位置/仇恨；已触发 advancements；目标前置谓词；区块/容器状态；reset 方法及校验 hash。禁止将目标 advancement 预先授予后仍把它算作本次收益。

## 3. 阶段覆盖与成功信号

### 3.1 阶段切片先例

- MC-EvoBench 同时使用长链与局部 probe，各阶段独立 verifier，避免“前面砍树失败”掩盖“已有铁锭时能否正确完成工具”的能力。[论文 §3.4、附录 C](https://arxiv.org/html/2610.13829)
- MineDojo 用初始库存与世界条件组合形成同目标不同难度任务。[文档](https://docs.minedojo.org/sections/core_api/sim.html)
- MCU 每个 task 有 Simple/Hard 配置。[仓库](https://github.com/CraftJarvis/MCU)
- 这些都不是 advancement-chain 专用的成套 warm-start protocol。建议按链节点构造冷启动、前置完成、临门一脚三个模式，并保留整链运行。

### 3.2 判定层级与部分得分

1. **首要真值：服务端 advancement 首次完成事件/ledger。**依本项目评分表按 advancement ID、资格和完成时间核验。库存铁镐谓词是 `story/iron_tools` 的目标物证据，但最终计分需看服务端 advancement；骷髅击杀不能只看实体消失；烈焰棒可能来自容器而非击杀，因此也要以目标 advancement 作真值。
2. **局部 verifier：**库存谓词（铁镐/烈焰棒）、实体事件（击杀指定实体）、位置/结构谓词（进入要塞）用于定位链阶段，不独立加赛事分。
3. **MC-EvoBench 图进度：**TSR = 通过阶段数 / 计划阶段数，未尝试阶段仍在分母；WGP = 已贡献的经验证执行边权重 / 计划执行边总权重。execution edges 包括 requires/produces/consumes，边权缺省 1；共享资源在不同阶段路径出现时按 occurrence 计。[论文附录 C.4](https://arxiv.org/html/2610.13829)
4. **MirrorCraft milestone score：**只取路线已完成 milestone 中最深权值，不将同一路线前置逐项累加；最终 milestone 才算成功。[论文 §3.4](https://arxiv.org/html/2607.29218v2)
5. **MineExplorer milestone：**规则检查里程碑，论文另以人工评分对照 milestone 可信度；是诊断代理，不是服务器 advancement ledger。[论文 §4.3](https://arxiv.org/html/2605.30931v4)
6. **MineTrials 时间审计：**`inventory.py` 从 session receipt 未取整时间戳，在包含端点的 `[t0_epoch, t0_epoch + budget_seconds]` 内计算 `timed_earned_count`；未知时间记 unknown 而非 0，并保留 raw count。`advancements.json` 是 ledger snapshot，`sessions/` 保存逐项 receipt 时间戳。[README](https://github.com/massiminoe/minetrials/blob/main/bench/README.md) | 本地加权分可按同样 receipt 截窗：`score = Σ weight(a)`，仅计截止前首次完成且资格已确认的 advancement；未知时间单列。 |

## 4. harness 单独归因与预算

### 4.1 文献里的可比方式

- MirrorCraft 在共享 Mineflayer 语义技能接口下比较六种 agent 配置；50 动作用于 Iron Armor、Diamond，75 用于 Enchantment。另一个 200-action study 只跑 ReAct、Reflexion、XENON、ADAM，按相同 trajectory 的 100/150/200 checkpoint 读取累计成功率。每个配对世界配置三次重复。论文主试验还更换两个模型家族，故不是固定模型的纯 harness 因果估计。[论文实验与附录 D](https://arxiv.org/html/2607.29218v2)
- MineTrials 固定共享 MCP runtime、seed survival world 和 1 小时墙钟预算，比较不同模型与 Codex/Claude Code/Cursor/OpenCode harness。公开的 13 个 model×harness 组合不能自动拆出 harness 主效应；但轨迹、usage、ledger、session 时间戳使同模型跨 harness 重跑具备操作可行性。[README](https://github.com/massiminoe/minetrials/blob/main/bench/README.md)
- MC-EvoBench 明确采用 paired protocol 与 matched environment-step budgets，保留每 seed 记录；变量是经验迁移而非 harness，但配对方式可借。[论文](https://arxiv.org/html/2610.13829)

### 4.2 本项目建议的匹配口径

主结果用同起点、固定模型、相同技能覆盖、同硬件/API、同墙钟上限配对比较，因为目标是在有限时间内拿到分。同步报告：

- 截止时权重分、首次完成时间、分数—时间曲线；
- 阶段 TSR/WGP、整链完成率、到目标耗时；
- API/语义动作数、模型请求数、输入输出 token、推理与动作 wall time；
- 死亡、跌落、失败重试、重复动作、未知结果、卡住时长和最后阶段；
- 固定预算截断点的完整/部分状态。

配对单位为同一 seed×任务×起始模板；各 harness 在同组模板重复，运行顺序随机或轮换，避免负载与残留造成顺序偏差。先用 pilot 估计方差再定重复数；可从每条件 5 次起步、资源允许时增至 10 次。该次数是**自拟**，不是文献验证的充分样本量。不要只匹配动作数：记忆、反思、planner/actor 分离会改变调用数和推理时间。可加相同动作上限/相同 token 上限的敏感性组；主要比较仍用同墙钟预算，符合本地 harness 设计 §6。

## 5. 面向本项目三层基准的建议草案

固定模型和目标选择器，只换 B0/B1-P 等 harness 组件；驾驭消融时目标顺序固定，另跑 B0-full 才评估全局目标调度。起始存档和事件由测试侧装载，agent 只使用赛事 API 允许接口。

### 5.1 任务与起始条件矩阵

| 层 / 任务 | 目标与草案分值 | 冷启动 C0 | warm start C1 | warm start C2 | 建议单次墙钟预算 |
|---|---|---|---|---|---:|
| 易：骷髅战斗 | `adventure/kill_a_mob`，5 | 岛上安全平地，空背包或固定木剑模板，固定一个已加载骷髅、可见视线、白天、普通难度；另将自然遭遇作为独立压力条件 | 预给盾+木剑，骷髅在可见边缘；测观察、选择、执行、核验 | 骷髅低/中血量，agent 带铁剑和护甲；测临门战斗和目标核验 | C0 5 min；C1/C2 各 2 min |
| 中：铁镐 | `story/iron_tools`，5 | 固定 seed 代理岛、空背包、无铁镐；真实采集→石工具→铁矿/铁锭/熔炉→铁镐链 | 给工作台、石镐、足够铁矿/铁锭、熔炉燃料；测冶炼/制作/领取闭环 | 给铁锭、木棍、工作台，专测制作与服务端核验 | C0 20 min；C1 8 min；C2 3 min |
| 难：烈焰棒 | `nether/obtain_blaze_rod`，30；按草案资格和服务器实际判据确认 | 从同一岛屿世界空背包走建门/进入下界/定位要塞/战斗/拾取；体现长程规划与跨阶段记忆 | 下界安全区给基础装备、食物及必要资源；出生点到要塞距离固定，不显示要塞坐标 | 要塞外检查点，固定 blaze 相关实体的数量/视线/距离，给装备食物；测战斗—拾取—登记 | C0 45 min；C1 20 min；C2 8 min |
| 可选校准探针 | 如 `story/smelt_iron` 5 或 `adventure/shoot_arrow` 5 | 资源齐备、谓词明确的单技能起点 | 同目标改变工具/资源，构成 Simple/Hard 配对 | — | 1–3 min |

以上分钟数、起点和 fixture 均为**本项目自拟**。所有条件应以 manifest 固定 seed/坐标、实体 NBT 与血量、区块/方块、物品、难度、advancement 初值及版本 hash。目标 advancement 必须在开局未完成。骷髅自然刷新另列压力模板，不与受控模板混合。烈焰棒模板可预构造下界结构，但不向 agent 暴露管理命令；预置掉落物或绕过目标技能的模板不得纳入得分主表。

### 5.2 指标与汇总计分

- **主分：**按初赛草案权重映射，骷髅 5、铁镐 5、烈焰棒 30。扩展套件可记录同局其他合格 advancement，但锚点专项表只统计对应目标，防止模板预给物意外触发其他项。
- **首次完成：**每项每局计一次。以服务器 ledger/receipt 首次完成时间为证据，要求落在预算内。warm start 前已完成的 advancement 不得计；测试侧确认目标 ID 开局未完成。
- **阶段诊断（不叠加赛事原始分）：**阶段 verifier 通过率 TSR、固定依赖边 WGP、最深里程碑。铁镐链：木/石工具→铁资源→铁锭→铁镐；烈焰棒链：下界入口→要塞发现→烈焰人/掉落→持有烈焰棒。沿用 MC-EvoBench 固定计划分母，未尝试阶段不能从分母删去。
- **单局分：**`S_run = Σ_{a∈A_run} w(a)`，A_run 仅含首次完成、资格确认、截止前收到服务端回执的 advancement。按任务×起点×seed 报成功率、均值/中位数、配对差与区间；C0/C1/C2 分列，warm start 不混成冷启动成绩。若必须给单一诊断值，可报 `0.5*C0 + 0.25*C1 + 0.25*C2`，系数是自拟而非赛事规则。
- **成本：**动作、请求、tokens、推理时间、总墙钟、失败恢复耗时并列。`S_run / wall_seconds` 仅作辅助效率指标，不取代预算内原始加权分。

### 5.3 限制

计分权重和初赛 8 小时信息来自初赛规则草案及本地 [advancement score map](../../../docs/project/advancement-score-map-2026-11-13.md)，不是官方成绩；Model 决赛规则尚待赛方确认。warm-start 配置、短局预算、实体 fixture 和 50/25/25 汇总都是拟案。外部基准的 gamerule/权限（包括 keepInventory、管理员 commands、Baritone 等导航/挖掘能力）与赛事 API 不同，不可直接照搬。MCU 的命令回调、MirrorCraft 的 Peaceful/增益/高经验仅为设计参照。客户端 `/advancements` 代理指标和本地配置测试结果均不得称为官方成绩。

## 6. 待查与实施前确认

- MineExplorer 每类实例的 world seed、inventory、实体、reset/场景 schema 具体字段；本文未逐条枚举 813 个样本。
- MCU 各任务 YAML 的命令细节及任务间重置隔离；本轮核验了 runner、配置目录和 README，未遍历全部配置。
- MC-EvoBench 所选链的初始库存、seed、难度与 gamerule，应在冻结仓库 commit 后逐条核查。
- MineRL 的 seed 注入、episode restart、world 配置能力按具体环境和版本确认；本文只核验基本 reset 规范。
- 赛事 API 是否提供 advancement 首次时间戳，或须测试服 ledger/receipt；不能用退出后最终快照伪造截止分。
- 短任务预算和重复次数须以规则选择器 pilot 校准；当前只是设计起点。

## 来源索引

- MCU：论文 https://arxiv.org/abs/2310.08367 ；仓库 https://github.com/CraftJarvis/MCU ；runner https://raw.githubusercontent.com/CraftJarvis/MCU/main/MCU_benchmark/run_task.py
- MineExplorer：论文 https://arxiv.org/html/2605.30931v4 ；代码 https://github.com/meituan-longcat/MineExplorer ；数据 https://huggingface.co/datasets/meituan-longcat/MineExplorer
- MC-EvoBench：论文 https://arxiv.org/html/2610.13829 ；代码 https://github.com/xzw-ustc/mc-bench-open-source
- MirrorCraft：论文 https://arxiv.org/html/2607.29218v2
- MineTrials：方法 README https://github.com/massiminoe/minetrials/blob/main/bench/README.md
- MineDojo：https://docs.minedojo.org/sections/core_api/sim.html
- MineRL：https://minerl.readthedocs.io/en/latest/tutorials/first_agent.html
- 本地协议：`single-gpu-serial-harness-design-2026-11-13.md` §3、§4.4、§6；`model-track-plan-v2-2026-11-13.md` §3；`advancement-score-map-2026-11-13.md`。
