# Odyssey 导入差异与存疑记录

合同：`docs/project/odyssey-skill-library-integration-2026-11-19.md`（sha256:37ba522575bec438146112bcfa7fbb22e26bd7df7ea2d10c8cb886b1714dda32）。
源：Odyssey commit `260303c8c0c5afd86d8b50edffb5ffac0de01d4f`（MIT）。配方真值：minecraft-data 1.21.11。
本文件只记不改：所有差异均保留 Odyssey 原值抄录，处置建议供终审与后续生产接入决策。校验器报告见 `validation-report.json`。

## batch-1-minerals（矿物与工具/盔甲链，44 条目）

### 1. lapis_lazuli — `odyssey_block_missing_in_1_21_11`
- 差异：Odyssey `map_name.json` 将 lapis_lazuli 展开为 `lapis_lazuli_ore` / `deepslate_lapis_lazuli_ore`；这两个方块名在 1.21.11 不存在，已改名为 `lapis_ore` / `deepslate_lapis_ore`（物品名 lapis_lazuli 未变）。
- 条目处理：sources/classExpansion 采用 1.21.11 新名；odysseyRef.keys 保留原键 `lapis_lazuli` 溯源；requiredTool=stone_pickaxe（pre_tool 原值，harvestTools 核实含 copper/stone/iron/diamond/netherite pickaxe）。
- 处置建议：以 1.21.11 命名为准；改名映射已记录，未静默替换。生产接入时沿用新名。

### 2. gold_ingot — `smelt_inputs_extended_beyond_odyssey`
- 差异：inputSources 在 Odyssey `pre_smelt.json` 输入 `raw_gold` 之外增加 `gold_ore`。
- 条目处理：建议值参照生产 `SMELTING_RULES.iron_ingot` 的 raw+ore 双输入模式；fuels=[coal,charcoal]、itemsPerFuelEstimate=8、furnaceTypes=[furnace,blast_furnace]。
- 处置建议：1.21.11 矿石可直接冶炼属实，扩展合理；规则整体标待核（needsReview），终审确认后接入。

### 3. copper_ingot — `smelt_inputs_extended_beyond_odyssey`
- 差异：inputSources 在 Odyssey 输入 `raw_copper` 之外增加 `copper_ore`。
- 条目处理与建议：同上（raw+ore 双输入，furnace+blast_furnace）。
- 处置建议：同上；待核确认后接入。

### batch-1 核对结论
- 7 个 mine 条目工具层级全部对照 1.21.11 harvestTools 核实：diamond/emerald/redstone/raw_gold=iron_pickaxe，lapis_lazuli/raw_copper=stone_pickaxe，coal=wooden_pickaxe；每矿物 ore+deepslate 双方块。
- coal 的 sources 与生产 ACQUISITION_SOURCES.coal 完全一致（交叉核对通过）。
- 35 个 craft 条目 odysseyEntry 逐字抄录 pre_item.json，校验器回填 matchesMinecraftData 全部 true（材料集合/数量/产出数/工作台需求与 1.21.11 一致，含 stone 工具材料的 cobblestone/cobbled_deepslate/blackstone 混合展开与 plank 类展开）。
- 抽查 13/44（30%）独立对照原表与 minecraft-data：0 问题。

## batch-2-stone-smelt（石头/建筑方块族 + 冶炼扩展，27 条目）

### 4. cobbled_deepslate — `missing_in_func_json`
- 差异：Odyssey `func.json` 无 cobbled_deepslate 键（覆盖缺口）；`map_name.json` 有 cobbled_deepslate→["deepslate"] 方块映射。
- 条目处理：family 取推导值 "mine"（挖 deepslate 方块掉落 cobbled_deepslate），sources=[{block:"deepslate",requiredTool:"wooden_pickaxe"}]（harvestTools 核实），odysseyRef 只引用 map_name.json。
- 处置建议：保留推导族值，不臆造 func 原值；缺口已记录。

### 5. cobbled_deepslate — `differs_from_existing_catalog_sources`
- 差异：本条目 sources 取 deepslate 方块（Odyssey map_name 推导）；生产 `ACQUISITION_SOURCES.cobbled_deepslate` 取 cobbled_deepslate 方块直采（wooden_pickaxe）。
- 条目处理：保留 Odyssey 推导来源并记录差异；两者在 1.21.11 均成立（deepslate 无精准采集掉落 cobbled_deepslate；cobbled_deepslate 方块本身也可直采）。
- 处置建议：本批为 declared 数据，不改生产。后续生产接入时建议保留生产直采来源，并可补充 deepslate→cobbled_deepslate 掉落来源；由终审决定。

### 6. deepslate_bricks — `craft_recipe_mismatch`
- 差异：Odyssey `pre_item.json` 为 4 polished_deepslate → 1（无需工作台）；1.21.11 原版为 4 polished_deepslate → 4（2x2 背包合成）。材料集合一致，产出数不一致（1.19.4 时代 Odyssey 数据漂移）。
- 条目处理：odysseyEntry 保留逐字抄录；校验器回填 matchesMinecraftData=false；差异已记录。
- 处置建议：以 minecraft-data 1.21.11 为配方真值（产出 4）；Odyssey 抄录值仅作参考，禁止直接当配方使用。

### batch-2 核对结论
- flint：family 取 func.json 原值 "mine"，sources=[]，声明 `resource:collect_mine`（gravel 概率掉落，declared，无执行器）。
- cooked_beef/porkchop/chicken/mutton：family=smelt，输入生肉来自 kill 族生物掉落（cow/pig/chicken/sheep），声明 `resource:kill_collect`，furnaceTypes=[furnace,smoker]，notes 注明来源。
- charcoal/iron_ingot（交叉核对）：smelt 规则与生产 SMELTING_RULES 逐字段一致。
- dirt 双方块展开（dirt+grass_block）、clay_ball 确定性掉落（clay 方块，requiredTool=null）、granite/diorite/andesite/sandstone/cobbled_deepslate 工具层级均经 harvestTools 核实；sand/gravel/dirt/grass_block/clay 无 harvestTools 数据，标 needsReview。
- 14 条 smelt 规则全部标待核（needsReview）。
- 抽查 10/27（37%，含 flint）独立对照原表与 minecraft-data：0 问题。
- 与 batch-1 零重叠（gold_ingot/copper_ingot 归 batch-1）。

## batch-3-routes（declared 成就路线，2 routes + 2 StageSpec）

无差异（0 discrepancies）。

### batch-3 核对结论（全量 100% 核查）
- route:diamond-resource-chain → minecraft:story/mine_diamond，stage:story/mine_diamond，completion minecraft:diamond ×1（scope current）。
- route:diamond-gear-chain → minecraft:story/shiny_gear，stage:story/shiny_gear，completion minecraft:diamond_boots ×1；intent 与 adaptation 注明原版判据保留头盔/胸甲/护腿/靴子四种钻石盔甲替代项（照铁链 iron_boots 选品方式）。
- achievementId 均取自 achievements.json 现有 99 项，无自造；StageSpec 全部通过 M0 协议 validateProtocol；templateId=template:resource-item-target；methodIds=[]；contentStatus=declared；与现有铁链 ID 无冲突。
- 溯源齐全：每条 route/stage 各 4 条来源——Odyssey 表（git:260303c8…，MIT）、转换合同（sha256:37ba5225…，与文件实算一致）、原版 1.21.11 jar advancement（document/revision 逐字复制自 achievements.json，已独立核验一致）。

## batch-4-collect-mine（collect_mine 概率掉落，2 条目）

### 7. flint — 跨批迁移（batch-2 → batch-4）
- 差异/背景：flint 原登记在 batch-2-stone-smelt（family "mine"，声明 `resource:collect_mine`，declared-only）。collect_mine 执行器在本块（A 块）落地后，flint 转为已实现能力条目；校验器强制跨批物品唯一，故整条目迁移到 batch-4。
- 条目处理：batch-2 删除 flint（27 → 26 条目）；batch-4 的 flint family=collect_mine，`dependsOnDeclaredCapabilities=[]`（能力已实现，不再声明依赖）。odysseyRef 保留 func.json/pre_collect.json 原键 `flint`，commit 不变。
- 处置建议：以 batch-4 登记为准；batch-2 既有核对结论中关于 flint 的描述（差异节 48 行）为迁移前历史记录，保留不改写。

### 8. wheat_seeds — `source_mapping_short_grass`（合同字面 grass_block vs 原版 short_grass）
- 差异：合同 §1.2.1 字面把 wheat_seeds 来源写作 grass_block；原版 1.21.11 中 grass_block 掉落 dirt，wheat_seeds 由 short_grass（mcData id 130，短草）概率掉落（1/8，~12.5%）。Odyssey `pre_collect.json` 原值为 `wheat_seeds ← "grass"`（旧版名称漂移）。
- 条目处理：生产 `ACQUISITION_SOURCES.wheat_seeds` 取 `short_grass`；odysseyRef.keys 保留原键 `wheat_seeds` 溯源，notes/crosscheck 记录映射；概率常量 12.5% 即 short_grass 的 1/8 掉落率（与合同给定常量一致，合同字面 grass_block 与其自身概率常量矛盾，short_grass 才符合合同意图）。
- 处置建议：以 1.21.11 真值 short_grass 为准；未静默替换 Odyssey 原值，偏差在此显式记录。合同文档本身未改动。

### batch-4 核对结论
- flint ← gravel 10%（1/10）；wheat_seeds ← short_grass ~12.5%（1/8）；均为 block≠item 的概率掉落，不加新 schema 字段。
- 概率来源经 Odyssey pre_collect.json + minecraft-data 1.21.11 双重核实；mcData drops 数组为战利品表派生留空，概率记录在 catalog.js DROP_PROBABILITIES。

## 汇总（全量校验终态）

- 校验器：`node cairn-fork/scripts/validate-odyssey-import.js` → 78 subjects，78 pass，0 fail，6 discrepancies，31 needsReview；报告 `validation-report.json`。
- needsReview 构成：batch-1 9 条（7 个既有目录交叉核对项 + 2 条 smelt 待核）；batch-2 22 条（14 条 smelt 待核 + 5 条 harvestTools 数据缺失 + 3 个既有目录交叉核对项）。均为合同允许的待核/提示项，非失败。
- 6 条 discrepancy 全部有记录与处置建议（见上）；其中 cobbled_deepslate 来源漂移与 deepslate_bricks 产出数差异需终审在生产接入时决策。
- 本阶段未改任何生产代码；kill/collect_mine 仅 declared 依赖声明，无执行器。

## 终审决策与生产接入记录（2026-11-19，MainAgent）

接线索引：catalog.js（ITEM_CATALOG 103 项 / ACQUISITION_SOURCES 37 项 / SMELTING_RULES 16 项）、achievement-catalog（生成器 1.1.0，catalogVersion 2026-11-19.1，declaredRoutes 3 / declaredStages 5）。

1. **cobbled_deepslate 来源漂移（差异 5）**：保留生产直采来源，**补充** deepslate→cobbled_deepslate 掉落来源（两者 1.21.11 均成立）。`task_engine_material_variants.test.js` 对应断言同步更新为双来源。
2. **deepslate_bricks 产出数（差异 6）**：以 minecraft-data 1.21.11 为真值（4 polished_deepslate → 4）。为使该配方可执行，**补充中间物品 polished_deepslate**（4 cobbled_deepslate → 4，minecraft-data 核实 ready）；Odyssey 批清单未含此中间项，属终审补全，记录在此。
3. **smoker 炉型收窄**：batch-2 熟肉规则建议 furnaceTypes=[furnace,smoker]；executor.js 冶炼仅支持 furnace/blast_furnace（smoker 执行未实现），生产接入收窄为 [furnace]（普通炉可烤肉，语义正确）。smoker 仍是被观察的设施类型，留待执行器支持后恢复。
4. **kill/collect_mine 依赖项**：flint 与生肉（beef/porkchop/chicken/mutton）不进 ITEM_CATALOG/ACQUISITION_SOURCES，保持 declared-only；熟肉进 ITEM_CATALOG 作为可寻址目标并注册冶炼规则，其输入链在 resolve 阶段因缺获取方法 fail-closed（unsupported_dependency_method），不构成虚假可执行声明。
5. **lapis 改名（差异 1）与矿石双输入扩展（差异 2/3）**：按建议接入（1.21.11 新名；raw+ore 双输入参照 iron_ingot 模式）。
6. 新增测试 `test/offline/task_engine_odyssey_catalog.test.js` 锁定以上决策；生成器扩展为从 batch-3-routes.json 合并钻石链（可再生，不覆盖）。