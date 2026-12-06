# 驾驭与模型基准：实例筛选与微调建议

后续版本：[16题核心候选与扩展报告审阅](benchmark-core-16-review-2026-11-14.md)已整合新增17个实例。本文件保留首轮筛选依据。

日期：2026-11-14。三名 Luna 子代理审计公开实例，主对话复核并统合。当前完成的是题目筛选；尚未运行游戏、迁移配置或测量墙钟耗时。

## 结论

已有基准可以减少任务定义、初始化配置和验证条件的设计工作。首轮建议以 **MCU 战斗场景 + MineDojo 床/烈焰棒目标 + MineRL 铁镐链** 为核心。它们覆盖几分钟的局部任务与几十分钟的连续任务；时长需要在赛事 API 上试跑后确定。

复用程度有显著差别：MCU 提供可翻译的场景命令，MineDojo 提供参数化目标及部分起点配置，MineRL 提供科技链和终止事件。它们都还需要接入本项目 Java 1.21.11 的初始化与验证层；目录里出现目标名，并不意味着已有可直接恢复的场景存档。

## 统一筛选口径

- 起始条件允许预置工具、设施、资源和实体。它们可以合理隔离游戏某阶段的能力；不要求每道题从自然空背包开始。
- 主要看任务保留了哪些决策与执行工作、与八小时游戏的联系，以及迁移时需补哪些东西。预给目标成品导致开局即达成的题目须改判据或剔除。
- 原子动作题可以辅助定位故障；核心套件仍需包含局部多步任务和连续长链。三个怪物、三个无关子目标都不能自动推出十几或几十分钟的时长。
- 各子报告 A/B/C 的定义不同，不跨报告比较字母。下表用具体改动说明成本，工程日与分钟估计不作为实测结论。

## 核心候选

| 拟测任务 | 已核实的原实例 | 可以直接借什么 | 需要微调什么 | 纳入判断 |
|---|---|---|---|---|
| 击杀一只骷髅 | MCU Simple `combat_skeletons` | 夜间、单个骷髅、装备和弹药的初始化命令 | 降低钻石装备配置到所需档位；决定是否保留夜视；绑定目标实体击杀证据 | 优先，短任务锚点 |
| 多敌人战斗 | MCU Hard `combat_skeletons` | 铁装备、三只骷髅、夜间雷雨场景 | 统一主要难度变量，明确击杀数量、生存与停止条件 | 扩展战斗档；不能先验标为10–20分钟 |
| 取得一张床 | MineDojo `harvest_1_bed` | 目标床数量与库存型验收 | 固定可达木材、羊毛来源及起点；统一1.21.11床颜色判据；可追加睡眠目标 | 优先；已有目标，仍需补场景 |
| 空背包取得铁镐 | MineRL v0.4.4 `MineRLObtainIronPickaxe-v0` | 空背包生存起点、工具科技链、制作铁镐终止事件 | 在1.21.11选择有合理资源距离的场景；重写旧物品映射；加入墙钟上限 | 优先，中长任务锚点 |
| 从准备态取得8根烈焰棒 | MineDojo `harvest_8_blaze_rod` | 真实存在的8根数量目标；Harvest数量参数 | 定义装备/食物/维度、传送门与要塞可达性；冻结起点；验证实际持有量达到8；按用途可改数量 | 优先，后期长任务锚点；世界配置工作仍较多 |
| 工具准备后采铁 | MCU Simple `mine_iron_ore` | 石镐与矿石方块初始化 | 定义数量、路径/可见性与实际拾取判据；适配原矿掉落 | 补充局部采矿能力；原题本身较短 |
| 取得原料并加工 | MCU组合 `build_a_waterfall_and_smelt_beef_and_collect_wool` | 羊、剪刀、生牛肉、煤和熔炉等准备配置 | 建议先保留剪羊毛与烤肉作为补给任务；去掉瀑布是本项目改题，不能称原题；明确数量目标 | 部分采用，补充生存补给与多目标执行 |

原文件入口：

- [MCU Simple 骷髅配置](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/task_configs/simple/combat_skeletons.yaml)、[Hard 骷髅配置](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/task_configs/hard/combat_skeletons.yaml)、[Simple 采铁配置](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/task_configs/simple/mine_iron_ore.yaml)。配置细节由 Luna 逐项读取，主对话重开 raw 骷髅文件时遇到 cache miss，未声称再次取到原文。
- [MCU 组合配置](https://github.com/CraftJarvis/MCU/blob/main/MCU_benchmark/task_configs/compositional/build_a_waterfall_and_smelt_beef_and_collect_wool.yaml)。组合 verifier 仍需编写。
- [MineDojo 展开任务目录](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/description_files/programmatic_tasks.yaml)、[初始化模板](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/description_files/tasks_specs.yaml)、[Harvest 实现](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/meta/harvest.py)。主对话复核展开目录中同时存在 `harvest_1_blaze_rod` 和 `harvest_8_blaze_rod`。
- [MineRL v0.4.4 原始规格](https://github.com/minerllabs/minerl/blob/v0.4.4/minerl/herobraine/env_specs/obtain_specs.py)。主对话复核空库存描述、科技链、默认6000环境步及铁镐制作终止处理。其源码注释的5分钟不能当赛事墙钟预算。

## 其他项目的用途与证据边界

**MineExplorer** 已读到云杉木→活板门（viewer行 `0001`）、煤→火把（`0082`）、牛皮→皮革靴（`0095`）等受控短链。预给工具和人工资源本身符合阶段测试需求，可以作为备选；其终点与当前比赛目标的联系弱于上述核心题，暂不优先投入。viewer行号、仓库目录号和metadata ID可能不同，迁移时必须三者对照，不能把行号当稳定task ID。

**MC-EvoBench** 的 `ore_mining_progression`、`combat_readiness` 适合参考阶段关系，但该分工没有成功读取 `benchmarks/v1/*.json` 原文，实例信息来自论文附录与仓库说明。先列为待验证，不作为已获得可迁移配置的题目。`combat_readiness` 还存在逐阶段profile切换问题，需要确认连续性。

**MirrorCraft** 本轮未取得可定位的原始场景配置，不列入低成本实例来源。

“在某条件下完成一条计分分支”仍有缺口。此次未核实到同时包含可复用初始场景、多个连贯计分进度和足够真实选择的现成分支题。可以未来将烈焰棒题接到酿造分支，但这属于本项目新增组合，不能报告为已有实例。

## 时间与计分

任务目标档位仍为几分钟、十几分钟、几十分钟。原基准主要给环境步数或没有明确时限；各子报告给出的分钟数均未实测。尤其MCU三只骷髅或近场三目标配置，可能很快完成，应按实际耗时归档，不能人为等待以凑长任务。

任务验收与草案成就分同时保存：床的持有不等于睡眠进度；8根烈焰棒目标不能在取得第一根时结束；骷髅专项还要确认击杀对象，`kill_a_mob` 单独不能排除击杀了别的敌对生物。初始状态已触发的进度不计为本次新增收益。

## 三份详细审计

- [MCU实例及命令](benchmark-instance-audit-mcu-luna-2026-11-14.md)：8个配置实例，含预置目标与VLM判据限制。
- [MineDojo / MineRL实例](benchmark-instance-audit-minedojo-minerl-luna-2026-11-14.md)：9项，含床、1/8根烈焰棒、铁镐科技链、版本和终止事件。
- [MC-EvoBench / MineExplorer实例](benchmark-instance-audit-chains-luna-2026-11-14.md)：资源链及短场景；注明未读到MC-EvoBench原始JSON的限制。

下一步是从核心表冻结任务目标与起点合同，再迁移最小一组配置并试跑校准预算。本次未开始这一步。
