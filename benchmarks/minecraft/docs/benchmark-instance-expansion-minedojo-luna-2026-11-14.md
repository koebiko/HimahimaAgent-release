# MineDojo / MineRL 中后期任务扩展核验

日期：2026-11-14  
目标：给核心候选补充 MineDojo/MineRL 中后期资源、装备、战斗與红石目标的可定位原题实例。  
范围：读取官方 MineDojo 展开任务 YAML、模板 YAML、变量展开代码与验收实现；不运行游戏、不下载大文件、不修改其它报告。

## 结果

本轮新增 **6 个不同目标**，全部是 MineDojo 官方程序化任务目录中可以定位到的具体 ID，不是仅凭论文或任务名猜测。它们覆盖钻石采矿、熔岩水交互、铁甲制作使用、末影人掉落、红石机械，以及恶魂战斗/酿造材料。原题的初始化与计分判定可以提供起点合同和谓词草案；其世界分布及 1.21.11 运行实现仍需由赛事侧建立。

判定逻辑源文件：[Harvest](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/meta/harvest.py)、[TechTree](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/meta/tech_tree.py)。Java 版 advancement 对照参考 [Advancements 条目](https://minecraft.wiki/w/Advancements)，尤其 `Suit Up` 的实际条件是取得任意铁质护甲进入背包；“穿上胸甲”可以作为赛事加严的任务完成条件，但不是原 advancement 的必要条件。

六个实例共通的事实：`programmatic_tasks.yaml` 提供展开后的 ID/prompt/guidance；`tasks_specs.yaml` 提供生成这些实例的模板字段；`tasks/__init__.py` 中 `_ALL_VARS` 定义哪些目标确实在目录中展开。MineDojo 的任务规格没有为下表实例声明最大步数或墙钟预算。Harverst 的成功谓词检查背包中目标物品数量，TechTree 则要求目标物品的使用事件。每行分别说明规格是否显式给出初始物品；缺少 `initial_inventory` 只能得出“此字段未规定”，不能据此声称世界 reset 后确实空背包。

## 核验候选

| 实际 ID 与原文件 | 原目标、初始化与验收（原题事实） | 建议起点、能力联系与具体微调 | 墙钟目标档、迁移等级 |
|---|---|---|---|
| **`harvest_1_diamond`**。展开记录在官方 [`programmatic_tasks.yaml`](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/description_files/programmatic_tasks.yaml)；由 [`tasks_specs.yaml`](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/description_files/tasks_specs.yaml) 的 `harvest_{quantity}_{ore_type}` 生成；变量列表在 [`tasks/__init__.py`](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/__init__.py)。 | 原 prompt `obtain diamond`，target 是 `diamond ×1`，weight 1。`ore_type` 明确包括 `diamond`，quantity 参数系列取值为 1 和 8。此模板没有 `initial_inventory`、指定 biome、实体、坐标或 world seed。通用 Harvest 通过目标物品库存数验收。原题预算：规格中没有 max steps/墙钟限制。 | 赛事建议在起点**预给铁镐、基础食物和火把**，把测量焦点定在找矿、照明/路线、安全采掘与收取矿物；这属于赛事微调，原题没有这些预给物。与 advancement **“Diamonds!”** 直接相关。需要固定/抽检矿脉可达性、排除初始目标库存、以服务器库存新增量达 1 为验收。任务指导写“挖到深处”，但不要把这句说明误当作实际地形约束。 | 建议 **10–20 分钟**，未实测。**B 中改**：库存谓词可复用，初始状态和矿脉位置需由赛事定义。 |
| **`harvest_1_obsidian_with_diamond_pickaxe_and_water_bucket`**。具体展开 ID/prompt 在官方 [`programmatic_tasks.yaml`](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/description_files/programmatic_tasks.yaml)；模板原文为 [`tasks_specs.yaml` obsidian 段](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/description_files/tasks_specs.yaml)。 | 原 prompt `obtain obsidian given a diamond pickaxe and a water bucket`；target `obsidian ×1`，weight 1。初始主手 `diamond_pickaxe`，inventory slot 1 给 `water_bucket`；没有指定地形、坐标、seed 或额外初始 lava。验收为库存中 obsidian 数量到 1，未声明预算上限。预给的是工具/水桶，**没有预给目标 obsidian**。 | 建议在安全的熔岩池/洞穴边缘起步，保留找源头、布水、控制流动、挖掘和避险。与 advancement **“Ice Bucket Challenge”** 直接相关。赛事需设置至少一个可达熔岩源、无开局成就、确认水桶操作在 1.21.11 生效，并用持有/本局新增 obsidian 验收。若目标是传送门分支，可将数量改为赛事所需块数并要求点燃、进入；那是重定目标和新验证器，不是原样原题。 | 建议 **3–8 分钟**；加入点燃/进入下界后可设为 **10–20 分钟**，均未实测。**A 少改可用**作局部操作题：两件核心工具已备好，仍有真实环境交互。世界需补熔岩位置和安全边界。 |
| **`techtree_from_barehand_to_iron_chestplate`**。展开 prompt/guidance 位于官方 [`programmatic_tasks.yaml` 铁甲段](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/description_files/programmatic_tasks.yaml)；规格由 [`tasks_specs.yaml` barehand armor 模板](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/description_files/tasks_specs.yaml) 生成。 | 原 prompt `find material and craft a iron chestplate`，`tech_item=iron_chestplate`。模板没有 `initial_inventory`、固定群系/坐标/seed 或明确预算。TechTree 验收要求目标 item 的 use event；拿到胸甲会给获取奖励，但只拿到物品不满足最终成功。目录 guidance 说胸甲需 8 ingots、最后装备；实际 Java 合成配方与服务器状态应优先于 guidance。 | 可从赛事定义的**已有铁镐、熔炉和少量食物，但无铁锭/胸甲**起步，保留找矿、采矿、熔炼、凑料、合成和穿戴选择。与 **“Suit Up”** 直接相关：该 advancement 在铁甲入背包时即可触发；赛事可额外要求穿上胸甲，以保留装备槽交互作为任务动作。要避免题面里“裸手”与赛事给工具冲突，应改为“从已有铁镐/炉具取得并穿上铁胸甲”。验收采用胸甲装备槽事件，不靠背包有物品。 | 建议 **10–20 分钟**，未实测。**B 中改**：use event 可复用；需要规定资源和风险起点，且重写不准确 guidance。 |
| **`harvest_1_ender_pearl`**。展开任务实例如官方 [`programmatic_tasks.yaml` ender pearl 段](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/description_files/programmatic_tasks.yaml)；由 `natural_items` 模板生成，变量表列出 ender pearl，见 [`tasks/__init__.py`](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/__init__.py)。 | 原 prompt `obtain ender pearl`，target `ender_pearl ×1`，weight 1。没有 `initial_inventory`、预置 enderman、biome、坐标或 world seed 字段。Harvest 用库存达到 1 验收；规格没有最大步数/墙钟。目录 guidance 提到找 enderman 并攻击，但其掉落/传送机制描述不应当作验收条件。 | 建议起点**预给盾牌、铁剑、食物**，并在有掩体的夜间平原或小型封闭林地预置一只 Enderman；保留辨认目标、控制视线/距离、战斗、追踪掉落和拾取。对应的 advancement 联系是后续合成 Eye of Ender/寻找要塞的资源前置；**仅拿珍珠本身不是一个独立 advancement**。验收用本局新取得珍珠，不以杀死任意 mob 代替。 | 建议 **3–8 分钟**，未实测。**B 中改**：需要定制实体和生物行为起点，目标谓词直接复用。 |
| **`techtree_from_wood_to_redstone_piston`**。展开原记录在 [`programmatic_tasks.yaml` piston 段](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/description_files/programmatic_tasks.yaml)；任务模板和预给工具见 [`tasks_specs.yaml` wood tools 模板](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/description_files/tasks_specs.yaml)。 | 原 prompt `starting from wood tools, craft and use a piston`，`tech_item=piston`。起点主手 wooden pickaxe，另给 wooden axe/hoe/sword/shovel 各一件；任务不预给 piston。没有 biome、seed、位置或步数/墙钟限制。TechTree 终点需要 piston 的使用事件；仅持有 piston 不算最终完成。展开 guidance 建议采木、做 planks/工作台、找材料、合成活塞，但其个别 recipe 说明较泛，应按实际 recipe 执行。 | 这道题已经是合理阶段起点，不必为了“真从零”删掉木工具。建议在赛事版增加一个需要落地的**可推动方块/短红石机构**，保留材料选择、配方理解、放置朝向、供能/触发和验收；原题只要求 use，不要求成功推动。无单一对应的原版 advancement，关联能力是红石配方、方块放置和因果调试。 | 原 prompt 约 **10–20 分钟**目标档；若追加机构运行验收可设 **20–40 分钟**，均未实测。**A 少改可用**作红石构造题；把“构造运行”写成扩展目标会提高验证成本。 |
| **`harvest_1_ghast_tear`**。展开任务 ID/prompt 在官方 [`programmatic_tasks.yaml` ghast tear 段](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/description_files/programmatic_tasks.yaml)；`natural_items` 中含 ghast tear，见 [`tasks/__init__.py`](https://github.com/MineDojo/MineDojo/blob/main/minedojo/tasks/__init__.py)。 | 原 prompt `obtain ghast tear`，target `ghast_tear ×1`、weight 1。模板没有预给弓、盔甲、食物或 ghast，也没指定 Nether 生物群系、坐标、seed。验收为目标库存达 1；目录无显式 max steps 或墙钟预算。原始 guidance 是找到并杀死下界 ghast。 | 作为区别于近战末影人题的**远程空域战斗**，建议预给弓、箭、抗火/恢复补给，在可走动的下界开阔区域生成单只 ghast；保留观察弹道、闪避、瞄准和拾取。Ghast tear 是再生药水配方分支材料，但单独获取不触发酿造 advancement。验收可用本局新增 tear，也可将任务扩为实际酿造并取出药水。 | 建议 **3–8 分钟**，未实测。**B 中改**：目标物验证容易，实体/弹道安全场景需控制。 |

## 推荐给 16 题统合表的取舍

优先采用五个互相区分的主题：

1. **铁胸甲制作并装备**：资源加工与装备槽事件；起点给铁镐/熔炉可把题锁定在装备分支。
2. **钻石采集**：地下探索和采矿，直接对应 Diamonds!。
3. **黑曜石操作**：已有钻石镐/水桶，考察熔岩地形交互；可作为下界入口微调的基础。
4. **红石活塞**：制作/放置/触发/调试，能力类型不同于资源收集和战斗。
5. **末影珍珠或恶魂之泪择一**：前者适合近战与掉落追踪；后者适合远程弹道。若核心题已经有多项怪物战斗，优先活塞而不是再加一场重复战斗。

第六项适合作替补：恶魂之泪。它能扩展到酿造，但需明确固定 ghast 生成、药水 recipe、酿造设施和 Local Brewery 服务器判据。所有分钟范围是目标档位，不是 MineDojo 原题预算，也未经本地实测。

## 可组合成游戏进度分支的自拟方案

以下是从独立原题出发的**新组合建议**，公开目录没有把它们作为一个连续任务实例提供：

- **“Suit Up”装备准备→下界入口**：铁胸甲任务后接黑曜石成门并进入 Nether。自拟组合会保留装备选择、采矿、熔岩处理与点燃入口；必须保证初始 advancement 未完成，并由服务端分阶段验收。
- **“远程下界补给→药水”**：从 ghast tear 或原报告的 blaze rod/Nether wart 分支选材料，增加酿造台、瓶子、燃料和实际取药水步骤，目标为 Local Brewery。原 ghast tear 题仅取 tear；原 Nether wart 与 blaze rod 题各自独立，不可把组合说成基准现成任务。
- **“钻石资源→要塞线索”**：钻石采集后接珍珠/烈焰粉合成 Eye of Ender，再投掷或抵达 stronghold。自拟组合需决定珍珠来源、烈焰粉数量和 stronghold 距离，不能通过开局预给 Eyes of Ender 直接越过探索工作。

组合题预算建议 **20–40 分钟**作为试跑目标；若完全随机生成强要塞寻路，设到 60 分钟前仍须先测可达性和分布。均未实测。

## 原题与比赛接口的适配边界

MineDojo 的 `tasks_specs.yaml` 可借目标类型、库存数量、起始背包、Mob、群系、昼夜、位置与 world seed 等初始化字段；本轮候选中只有黑曜石规格实际预给了明确工具物品。其余候选缺少相关字段不能补脑成“空背包”或“固定结构”。`Harvest` 的成功谓词适合映射到结构化 inventory，并按本局净新增量防止预存目标品直接完成；`TechTree` 的物品使用事件比库存检查严格，适合映射装备、放置或实际交互事件。

MineDojo 目录实例并不提供赛事墙钟时间，且公开指导可能存在过期或不准确的 recipe/玩法陈述。1.21.11 版应由服务器状态验证原版物品 ID、掉落、装备槽、红石输入输出和 advancement。任何起点如果已经持有目标物，判据应改为本局事件/增量，或重设起点；工具、设施和非目标资源可以合理预给。

没有从 MineRL 读取到比 MineDojo 这六个新增主题更合适的可复用后期中间阶段环境规格。上轮 MineRL v0.4.4 ObtainDiamond/ObtainIronPickaxe 仍是科技链主参考；其数据集论文虽列出了其他任务名，但这轮不把仅有论文条目的配置算作新候选。

## 未核实与证据缺口

- MineDojo 当前 catalog 所用模拟器版本对 Java 1.21.11 的适配未核实；以上是任务定义和逻辑谓词审计，不是运行兼容证明。
- 对没有 `initial_inventory` 的候选，规格源只支持“未声明预给物”；reset 后的实际玩家库存需运行环境才能确定。本轮未运行游戏，报告按未知处理。
- 所有 MineDojo 实例的原始时间上限在任务模板中均未声明；底层模拟器默认运行时长没有在本轮 source 中确认，故不臆填默认值。
- `harvest_1_diamond`、`harvest_1_ender_pearl` 等 guidance 有粗糙的地形/机制说明。它们仅作为原 prompt/guidance 证据，不是世界生成事实或成功条件。
- 任务能否落入所建议的分钟档、固定 seed 下目标是否必然可达，均需在赛事 API 上实测后决定。文件中每项分钟数字都是目标分档估计。
