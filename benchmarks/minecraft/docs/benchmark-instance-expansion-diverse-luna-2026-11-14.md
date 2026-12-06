# MineExplorer 多样任务实例扩充

日期：2026-11-14  
分工：从 MineExplorer 公开样本补充核心 shortlist 尚未覆盖的探索、设施、农场和交易目标。明确排除已入 shortlist / 上轮审计的 `0000`、`0001`、`0038`、`0057`、`0081`、`0082`、`0095`、MC-EvoBench `ore_mining_progression` 与 `combat_readiness`。

## 结论

新增 **5 个可定位且已读原始 JSON 的候选**，内部 JSON ID 分别为 `1090`、`1097`、`0992`、`1175`、`1177`。样本目录号/viewer 行号不是 JSON `id`，下文同时列三者。它们分别保留了：破障进入农场并收获/制种；找到两名村民、出售物资并购买装备；进入建筑、破除内部门槛、取用箱中材料并制作两件物品；跨花园、池塘、树林定位并采集；定位熔炉设施、冶炼和制作装备。

这些实例能当成短任务的场景和验收起点；原题都很紧凑，不能仅凭“4 milestones”声称需要十几分钟。建议先把它们当 **3–8 分钟短任务候选**；若实测低于该档，再扩大区域间距、加自然地形/生存条件或接一条真实 advancement 分支。所有分钟数均为**设计目标、尚未实测**。

## 预算解释

MineExplorer 的样本 `metadata.json` / `milestones.json` 没有单题 wall-clock 或单题步数配置。论文评测协议给每个实例最多 **1,800 environment steps**，每步在模拟中执行 **0.1 秒**，即最多 180 秒模拟时间/约 3 分钟交互视频；这不等于推理与工具调用的墙钟时间。[论文 Evaluation Details](https://arxiv.org/html/2605.30931v4#S4.SS1)。迁移时应另设赛事墙钟上限，并在赛事 API 运行后标定实际耗时。

## 新增候选

### 1. MineExplorer viewer `0016` / JSON `id=1090`：进农场、收获并制种

- **原始文件**：[metadata.json](https://github.com/meituan-longcat/MineExplorer/blob/main/benchmark/0016/multi-agent/metadata.json) · [milestones.json](https://github.com/meituan-longcat/MineExplorer/blob/main/benchmark/0016/multi-agent/milestones.json)。`metadata.json` 的 `id=1090`、`sample_idx=1090`；同一条 HF viewer 行标 `0016`。
- **原题与场景**：`Find the daylight detector on the stone pedestal. Mine through the sand wall to access the enclosed farm. Mine a melon block inside the farm. Then mine a pumpkin and craft it into pumpkin seeds.` 命令铺草地、造石砖围墙与 2 格高沙墙，放 daylight detector、工作台、farmland、melon 和 pumpkin；玩家出生点在墙外。显式发放 wooden pickaxe ×1、wooden shovel ×1；未见其他预给物，原文件也没有独立的 inventory reset 字段。
- **验收**：daylight detector 的 `position_near_with_facing`（spawn-relative `[3,1,3]`、距离 ≤5、朝向容差 60°）；挖得 sand ≥1；挖 melon 后 inventory 有 melon_slice ≥1；制作后 pumpkin_seeds ≥1。这里的“农场”是预摆成熟作物/果块，题目不含播种、生长等待或收成循环。
- **预算**：原数据没有单题 budget；MineExplorer 论文上限 1,800 environment steps（每步 0.1 秒模拟）。
- **能力/成就联系**：寻路识别地标、工具选择、破障、区分果块掉落、从 pumpkin 制 seed。它本身没有完成 `A Seedy Place` 所需的种植动作；可在赛事微调中加“把种子种入耕地”并用 advancement ledger 验收。
- **建议起点与微调**：保留 shovel/pickaxe 和“工具支持有意义工作”的起点；把巨型横向沙墙改成宽度有限、路线仍可选择的障碍，农田内保留不同可收获作物。完成制种后要求实际种下至少一粒，从而接上 advancement。预计工程 **中**（重写命令和完成谓词、API 位置/库存证据适配）；初次目标档 **3–8 分钟**，未测。

### 2. MineExplorer viewer `0019` / JSON `id=1097`：找村庄设施、出售鱼货再换装备

- **原始文件**：[metadata.json](https://github.com/meituan-longcat/MineExplorer/blob/main/benchmark/0019/multi-agent/metadata.json) · [milestones.json](https://github.com/meituan-longcat/MineExplorer/blob/main/benchmark/0019/multi-agent/milestones.json)。内部 `id=1097`、`sample_idx=1097`。
- **原题与场景**：先找 birch stairs，再采 cornflower，向 fisherman 出售 Raw Cod 赚 emerald，最后和 leatherworker 交易取得 Leather Pants。初始化摆放 birch stairs 和 cornflower；两名 villager 分置在出生点约 `(3,0,-3)`、`(-3,0,-4)`，均 `NoAI` 固定位置；起始给 Raw Cod ×24、emerald ×10。fisherman 每 6 cod 换 1 emerald；leatherworker 以 4 emerald 卖 leather leggings（游戏内部 ID，对应皮革裤）。
- **验收**：楼梯用 `position_near_with_facing`，目标约 `[5,0,6]`、最大距离 16、朝向容差 60°；cornflower 库存 ≥1；出售 cod 后 emerald 数达到 11（起始 10，至少卖 6）；最终 leather_leggings 库存 ≥1。题目本身没有显式验收“发生第二次 villager trade”事件，但裤子库存证明结果。
- **预算**：原样本无单题步数/时限；统一评测上限为 1,800 environment steps × 0.1 秒模拟/步。
- **能力/成就联系**：跨多个点位找地标、开交易界面、计算/管理货币、连续使用两种 villager offer。第一次交易可触发原版 `What a Deal!` 分支；应检查 advancement 是否在本次新获，而不是只依据起始 emerald 或 inventory 终态。
- **建议起点与微调**：保留 24 cod 和 10 emerald 作为合理的交易准备资源，不需从空手钓鱼开始；把两个交易点分置在真实小村落不同建筑，加入可绕行的街巷/障碍，并将 leatherworker 交易作为末端目标。若想进入 **10–20 分钟**档，需把当前约 10 格内的紧凑布局改成较大的村庄探索路线；这属于新布局，预计工程 **中**。短版 **3–8 分钟**仅为未测目标。

### 3. MineExplorer viewer `0033` / JSON `id=0992`：进建筑、开内门、取材料并制作

- **原始文件**：[metadata.json](https://github.com/meituan-longcat/MineExplorer/blob/main/benchmark/0033/multi-agent/metadata.json) · [milestones.json](https://github.com/meituan-longcat/MineExplorer/blob/main/benchmark/0033/multi-agent/milestones.json)。内部 `id=0992`、`sample_idx=992`。
- **原题与场景**：找石砖建筑的 oak door，进屋挖掉挡住后室的 birch trapdoor，再用箱子材料在 crafting table 制作 iron bars 与 stone stairs。建筑约从 spawn-relative `(2,0,2)` 到 `(12,5,12)`；入口门在 `(7,1–2,2)`，内墙在 z=7，trapdoor 位于 `(7,1,7)`；后室有工作台 `(9,1,10)` 和箱子 `(5,1,10)`，箱中放 iron ingot ×6、stone ×12。已读命令以 `/fill`、`/setblock`、`/data merge block` 建筑和箱子；未见实体或 `/give` 起始物。**初始背包是否显式清空：文件未声明，未知。**
- **验收**：oak door 的 `position_near_with_facing` 目标 `[7,1,2]`、距离 ≤5、朝向容差 60°；birch_trapdoor inventory ≥1；iron_bars ≥1；stone_stairs ≥1。两个制作节点分别消耗箱中 6 iron ingots 和 6 stone 的配方材料。
- **预算**：原样本未配单题步数/时限；统一评测最多 1,800 environment steps × 0.1 秒模拟/步。
- **能力/成就联系**：从外部识别入口、开门、室内路线和遮挡关系、判断挡路方块是否可破、搜索箱子、跨房间到工作台、完成两个配方。拾取 iron ingot 可能触发 `Acquire Hardware`，但真实 1.21.11 的触发与“拾取箱中物品”路径须在赛事版本核对；楼梯/铁栏本身不是这里可确认的 advancement 终点。
- **建议起点与微调**：保留 6 ingots、12 stone 和设施分隔，让任务聚焦“找入口—处理障碍—取材—用工作台”；可略扩大后室入口到工作台的路线，并加一个不影响目标的侧间作为可选路径。若要直连计分分支，将箱中铁锭改为铁矿石并让玩家使用熔炉，但那会与候选 5 的冶炼链接近，避免将两题作为两个核心题同时计数。预计工程 **低到中**；目标 **3–8 分钟**，未测。

### 4. MineExplorer viewer `0040` / JSON `id=1175`：花园、池塘、树林和工作台跨点导航

- **原始文件**：[metadata.json](https://github.com/meituan-longcat/MineExplorer/blob/main/benchmark/0040/multi-agent/metadata.json) · [milestones.json](https://github.com/meituan-longcat/MineExplorer/blob/main/benchmark/0040/multi-agent/milestones.json)。内部 `id=1175`、`sample_idx=1175`。
- **原题与场景**：找东侧 lilac 花，去东南 pond 找 tall seagrass，去西侧 dark oak grove 采木，最后在树林旁工作台把起始的 9 diamonds 合成 diamond block。生成命令在平台放 lilac、挖出水池并放 tall seagrass，造三根 dark oak trunks 和叶冠，放工作台/箱子；出生给 iron axe ×1、diamond ×9。实体条件未列生物。
- **验收**：lilac 的 `position_near_with_facing` target `[5,0,4]`、距离 ≤8、朝向容差 60°；tall_seagrass target `[8,0,8]`、距离 ≤10、朝向容差 60°；dark_oak_wood inventory ≥1；diamond_block inventory ≥1（需用工作台消耗 9 diamonds）。
- **预算**：JSON 不含独立 budget；统一评测最多 1,800 environment steps × 0.1 秒模拟/步。
- **能力/成就联系**：辨认路径标记、跨不同方向找水生资源/树林/工作台、工具采集和资源整合。diamond block 配方需要九颗钻石已预给，且“取得钻石”阶段很可能在起始资源注入时已经满足或触发；因此不能把该题当成取得钻石 advancement。实际目标是多个地点间规划和合成。
- **建议起点与微调**：保留 axe、池塘、树林、工作台与 nine-diamond end goal，扩大各地点间距至可感知的多段路线，并让树林采集物真的参与一件木制工具/设施制作；如果 diamond advancement 在启动时已达成，则换成未完成的分支终点。预计工程 **中**；短版目标 **3–8 分钟**，扩展路线后可再试 **10–20 分钟**，均未测。

### 5. MineExplorer viewer `0070` / JSON `id=1177`：找工作站并冶炼制作铁靴

- **原始文件**：[metadata.json](https://github.com/meituan-longcat/MineExplorer/blob/main/benchmark/0070/multi-agent/metadata.json) · [milestones.json](https://github.com/meituan-longcat/MineExplorer/blob/main/benchmark/0070/multi-agent/milestones.json)。内部 `id=1177`、`sample_idx=1177`。
- **原题与场景**：在 spawn 约 9 格处找 acacia wood cluster，再找约 11 格处以 dark oak pressure plate 标记入口的 cobblestone workshop；进入后用 blast furnace 把铁矿冶炼成铁锭，再到 crafting table 制作 iron boots。workshop 大致为 `(-8,0,-8)` 到 `(-3,0,-4)`，炉在 `(-7,0,-7)`、工作台 `(-6,0,-7)`。初始化 `setblock/fill` 摆 5 格高 acacia log 集群与建筑/门口压力板、blast furnace 和 crafting table；起始发 iron_ore ×8、coal ×8，无 iron ingot/boots。未声明实体。
- **验收**：acacia cluster 的 `position_near_with_facing` target `[7,2,5]`、距离 ≤16、朝向容差 60°；pressure plate 标记点在 `[-5,0,-3]`，位置/朝向验收；熔炼后 inventory iron_ingot ≥1；制作后 iron_boots ≥1。**炉节点验收看产物**，能验证有效冶炼，而不只验证玩家靠近炉子。
- **预算**：JSON 无单题步数或分钟；统一上限 1,800 environment steps × 0.1 秒模拟/步。
- **能力/成就联系**：从线索寻找第二地点、进入小型室内、选择熔炉、投料/燃料、等待产物、转向工作台完成配方。冶炼 iron ingot 与 `Acquire Hardware` 分支相关；制作 iron boots 是装备准备，不等同 `Suit Up`（后者针对铁护甲装备）。
- **建议起点与微调**：这是最适合当“设施链”短题的候选；保留 8 iron ore、8 coal、预置 blast furnace/table，给 Agent 足够材料但仍要求找站点、实际熔炼和合成。若赛事 API 支持实体/方块交互，验收记炉中输入、燃料消耗、iron ingot 产出与 boots；增加地图间距/自然地形和生存风险后再试 **10–20 分钟**档。原紧凑场景更像 **3–8 分钟**任务。改造量 **中**，时间均未测。

## 核心优先级、替补与迁移边界

建议新 shortlist 优先纳入 1) `0070` 冶炼设施链、2) `0019` villager 买卖闭环、3) `0033` 建筑内部路线与多配方、4) `0016` 破障进入农场并制种、5) `0040` 多地点资源导航。它们覆盖的工作不同，没有按同一任务调数量或换工具重复凑数。

若需要单独测“进入一个功能设施并理解其用途”，`0017 village_library_with_lectern` 是可读的替补：metadata/milestones 指向 4–8 格外的建筑、门口路径、书架/灯光和室内 lectern，目标是走入并面向 lectern；但只有一个 find milestone，工作量较小，建议只作导航回归，不占核心位。[原始 metadata](https://github.com/meituan-longcat/MineExplorer/blob/main/benchmark/0017/multi-agent/metadata.json) · [milestones](https://github.com/meituan-longcat/MineExplorer/blob/main/benchmark/0017/multi-agent/milestones.json)。

MineExplorer README 明确其沙盒使用 MineStudio HTTP API、首人称截图和逐步动作；其 README Docker 环境为 Java 8，而本赛是 Java 1.21.11 结构化 API。[项目 README](https://github.com/meituan-longcat/MineExplorer#1-minecraft-sandbox-environment)。不能直接搬其像素控制器。可以复用的具体资产是这里逐题 JSON 的 `/fill`、`/setblock`、`/summon`、`/give`、箱子 NBT、目标说明和 milestone 结构；需把命令变成赛事安全的 evaluator-side 初始化，把 `inventory_has` / `position_near_with_facing` 转成赛事 API 查询或事件，并把任务结束接到本地 wall clock。

MC-EvoBench 上轮只能读到 README、文档和论文附录，没读到 `benchmarks/v1/*.json` 原文；本轮不把附录表里的名字加进已核实名单。Voyager/Odyssey 在本轮也未找到比这些完整 task JSON 更适合且可打开原场景初始化与验收的任务配置，故未计候选。

## 证据与未决项

- 五个候选的原始 `benchmark/NNNN/multi-agent/metadata.json` 与 `milestones.json` 已通过文件 URL 实际打开；内部 `id/sample_idx` 与目录编号的对应关系已逐个记录。HF viewer 数据行可作交叉检索，但稳定引用优先使用仓库文件路径。
- 数据文件未声明 MineExplorer 实例的单题 step limit、wall-clock deadline 或具体 Minecraft 版本；这些统一预算来自论文评测协议。初始玩家背包只对有 `/give` 的样本列明；`0033` 未声明完整初始背包，故报告为未知。
- 本轮未启动 Minecraft、未下载 world/game/model，也未测迁移工时或任何墙钟分钟数。
- 这些题使用程序摆放的 block/entity 与很近的目标，是可复用的受控场景；实际比赛价值取决于把它们接到真实游戏状态、进度事件与地图选择里。不能把 viewer 的位置判定直接当作赛事分数。
