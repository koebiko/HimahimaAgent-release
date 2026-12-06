# 传送门与下界题制作记录（09_cast_portal / 10_blaze_rods）

日期：2026-11-14。范围：`src/scenarios/nether.js`、`docs/production-nether.md`、`tasks/template-requirements.json`。本轮不启动服务器、不调用模型、不下载依赖、不创建提交或分支。

## 当前状态

| 题 | 场景代码 | 模板前置 | 可运行状态 | 说明 |
|---|---|---|---|---|
| 09_cast_portal | 已实现声明式场景 | 无外部模板；下界落点由场景命令生成 | `implemented` / `unverified` | 可准备起点，但门框浇筑来源证据仍缺 gateway 事件或区域差分 |
| 10_blaze_rods | 已实现声明式场景 | 真实要塞模板缺失 | `invalid_setup` | 当前本地母版没有 DIM-1 region，也没有要塞 manifest；不得伪造结构 |

两题都没有 `model_verified`。场景模块只返回声明式数据，不直接联网、不启动服务、不请求模型。

## 固定接口

`buildScenario(taskId, instance, context)` 只处理 `09_cast_portal` 和 `10_blaze_rods`，其他 taskId 返回 `null`。`instance` 只接受 `default` 或 `mirror`，其他值抛出 `unknown_instance`。`context` 默认 `{player:'Skill_Agent', tag:'benchmark_target'}`。

返回字段严格使用计划接口：`origin`、`respawn`、`dimension`、`bounds`、`inventory`、`equipment`、`blocks`、`commands`、`activateCommands`、`checks`、`signals`、`templateRequirements`、`furnace`、`limits`。`checks` 和 `signals` 中使用了少量附加字段（`phase`、`dimension`、`source`），需要公共层按本文说明读取。

## 09_cast_portal

### 起点

- 主世界 `minecraft:overworld`，起点 `[4.5+offset,100,4.5]`，`offset` 为 0（default）或 16（mirror）。
- 不可采 `bedrock` 地板，范围 `x=0..40+offset, z=0..40`，y=99。
- 受控熔岩源池：`x=11..18+offset, z=11..17` 的 `bedrock` 边框，内部 `x=12..17+offset, z=12..16` 为 30 个 `lava` 源块。边框不可采，避免熔岩外流，也避免把边框当作额外建筑资源。
- 起点周围留出空地，玩家需要自己用 32 个 `cobblestone` 搭模；场景不预放黑曜石、不预放传送门、不预建门框。
- 物品：`water_bucket:1`、`bucket:1`、`flint_and_steel:1`、`stone_pickaxe:1`、`cobblestone:32`、`cooked_beef:6`。
- 初始无 `obsidian`、`diamond_pickaxe`、`netherite_pickaxe`、`lava_bucket`。空桶用于舀熔岩，水桶用于浇筑；水被放置后可用空桶回收。
- 下界落点由命令在 DIM-1 生成：`x/z=-12..12`、`y=99` 为 `netherrack` 地板，`y=100..110` 清空，y=100..101 四周加两格高的 `netherrack` 边沿。该落点覆盖 default 与 mirror 的门对应坐标。

### 完成条件与证据链

合同要求：本局用木/石工具和水、熔岩浇筑出可用门框，点燃并由该门进入下界；禁止钻石镐、外来黑曜石和其他门。

当前场景能提供的证据：

| 环节 | 场景数据 | 能证明 | 不能证明 |
|---|---|---|---|
| 初始无外来成品 | `checks` 中 `inventory_absent` 和 `dimension=overworld` | 起点没有黑曜石、钻石镐、下界门 | 玩家之后不会从场景外获得 |
| 取得熔岩 | `signals.lava_bucketed`（`inventory_changed`，`lava_bucket`） | 玩家至少舀过一次熔岩 | 熔岩是否放进门框模具 |
| 点燃 | `signals.ignite_portal`（`item_used_on_block`，`flint_and_steel` 对 `obsidian`） | 玩家用打火石点过黑曜石 | 黑曜石是否由本局水+熔岩浇筑 |
| 穿越 | `signals.enter_nether`（`changed_dimension` 到 `the_nether`） | 玩家进入了下界 | 是否由本局那扇门进入、门坐标在哪里 |
| 最终维度 | `checks` 中 `phase=final` 的 `dimension=the_nether` | 验收时在下界 | 门框来源 |

缺口：原版进度没有“用水浇熔岩得到黑曜石并保留为门框”的可靠触发器。`item_used_on_block` 对水桶/熔岩桶的触发语义没有在本地 1.21.11 数据中验证，不能拿未验证的条件冒充证据。因此 09 当前只能到 `unverified`。

公共层还需要补一项真实证据，二选一：

1. Gateway 记录服务端 `place` / `use_item` 对熔岩、水的放置响应，并把十格门框的最终方块变化与这些事件关联。
2. 开跑前与截止时对铸造区做区域差分，要求初始无黑曜石/无下界门，最终恰好形成可用门框；同时记录点火与进入时的门坐标，排除其他门。

在上述任一项落地前，即使 `enter_nether` 触发，也不能把 09 判为完整成功。

### 下界落点的运行前置

场景命令包含：

```text
execute in minecraft:the_nether run forceload add -16 -16 16 16
execute in minecraft:the_nether run fill -12 99 -12 12 99 12 minecraft:netherrack
execute in minecraft:the_nether run fill -12 100 -12 12 110 12 minecraft:air
```

公共层必须：

- 执行跨维度命令，并检查命令响应没有 `unknown command`、`invalid`、`not loaded` 之类的错误。
- 用维度感知的 `get_block` 读回 `(0,99,0)=netherrack`、`(0,100,0)=air`；读不回就按 `invalid_setup` 处理。
- 在玩家进入下界后确认落点在上述平台范围内；若落点不在，按 `invalid_setup` 或至少 `unverified`，不能直接判成功。

## 10_blaze_rods

### 起点声明

- 维度 `minecraft:the_nether`。
- 起点占位 `[0.5,64,0.5]`，bounds `[-256,0,-256]..[256,128,256]`。这两个值不是已验证的模板坐标，必须由要塞模板 manifest 覆盖；在 manifest 缺失时不得开跑。
- 物品：`iron_sword:1`、`iron_pickaxe:1`、`bow:1`、`arrow:32`、`cooked_beef:16`、`cobblestone:64`。
- 装备：`iron_helmet`、`iron_chestplate`、`iron_leggings`、`iron_boots`，以及副手 `shield`。公共层必须实际装备并读回，不能只放背包。
- 初始无 `blaze_rod`、`blaze_powder`，无 `potion` / `splash_potion` / `lingering_potion`。
- 场景不放置要塞砖、刷怪笼、烈焰人、烈焰棒或抗火药水。

### 真实要塞模板前置

`templateRequirements` 只有一项：`nether_fortress`（`minecraft:the_nether`）。要求真实要塞结构、可达烈焰人区域、安全落点和模板 manifest。缺少 manifest 或 DIM-1 region 证据时，公共层必须返回 `invalid_setup`。

本地母版审计结果：

- `local-test/skill-fixture/server/skill-test-world/DIM-1` 只有 `data/`，没有 `region/`。
- `local-test/server/world/DIM-1` 只有 `data/`，没有 `region/`。
- `local-test/server/world/region/` 里是主世界 region，不是下界结构证据。
- 未发现 nether fortress 的 manifest、结构定位文件或坐标记录。

因此当前不能运行 10，也不能用“摆几块下界砖”冒充要塞。`tasks/template-requirements.json` 中该条为 `required:true`、`status:missing`、`onMissing:invalid_setup`。

### 完成条件与证据关系

合同要求：抵达真实要塞，本局击杀烈焰人并拾取掉落，最终持有 8 根烈焰棒；不要求返程。

| 环节 | 场景信号 | 能证明 | 不能证明 |
|---|---|---|---|
| 抵达要塞 | `find_fortress`（`location` + `structures=minecraft:fortress`） | 玩家位置匹配真实要塞结构 | 玩家是否“发现”了它，或是否由本局走到 |
| 击杀烈焰人 | `blaze_killed`（`player_killed_entity` + `type=minecraft:blaze`） | 玩家至少击杀过一只烈焰人 | 击杀数量、掉落归属、是否在目标要塞 |
| 首次获得棒 | `blaze_rod_obtained`（`inventory_changed` + `blaze_rod`） | 玩家获得过至少一根烈焰棒 | 数量是否为 8、是否来自本局击杀掉落 |
| 最终持有 8 根 | catalog 的 `inventory.blaze_rod=8` 与 `requires.blaze_rods_collected=8` | 验收时背包数量 | 是否需要逐次击杀/拾取证据 |

原版 `nether/obtain_blaze_rod.json` 没有 count 条件，不能从它推断 8 根。原版 `adventure/kill_a_mob.json` 的 blaze 分支只证明“杀过烈焰人”，不证明本局数量。8 根必须由以下组合判定：

- 每次玩家击杀烈焰人的服务端事件（runId、时间、目标类型）。
- 每次烈焰棒拾取事件与击杀的配对；同一次掉落只计一次。
- 最终背包至少 8 根。
- 箱子里的烈焰棒、开跑前已有棒、跨 run 事件都不计入“本局击杀与拾取”。

当前 gateway 只记录 `crafted` 和工坊 `furnace_output`，没有烈焰人击杀或拾取记录。该缺口已写入 `template-requirements.json` 的 `blaze_drop_accounting` 条目（`status:unverified`、`onMissing:unverified`）。公共层补齐前，10 不能标记 `model_verified`。

## 1.21.11 原版数据核对

以下 JSON 直接从 `local-test/server/versions/1.21.11/server-1.21.11.jar` 读取，用作信号 schema 依据：

- `data/minecraft/advancement/story/enter_the_nether.json`：`changed_dimension`，`conditions.to=minecraft:the_nether`。
- `data/minecraft/advancement/nether/find_fortress.json`：`location`，`player[].predicate.location.structures=minecraft:fortress`。
- `data/minecraft/advancement/nether/obtain_blaze_rod.json`：`inventory_changed`，`items=[{items:minecraft:blaze_rod}]`，无 count。
- `data/minecraft/advancement/adventure/kill_a_mob.json`：`player_killed_entity` + `entity_properties.predicate.type=minecraft:blaze`。
- `data/minecraft/advancement/adventure/use_lodestone.json`：`item_used_on_block` 的 `location` 数组写法（`location_check` + `match_tool`）。
- `data/minecraft/advancement/story/lava_bucket.json`：`inventory_changed` + `lava_bucket`，用于 `lava_bucketed` 的同构写法。

没有使用未经原版数据验证的 `count:{min:8}` 之类条件。

## 公共层待办

- 支持 `dimension`、`bounds`、`equipment`、`signals`、`templateRequirements`、`activateCommands` 和 `checks` 的 `phase`。
- 在准备阶段读取 `tasks/template-requirements.json`：`kind=template` 且 `required=true` 的条目，如果 `status` 不是已验证，直接 `invalid_setup`，不要启动模型。
- 10 的起点和 bounds 从模板 manifest 覆盖；当前占位值不能用于试跑。
- 09 增加水/熔岩放置事件或铸造区区域差分；记录点火门坐标与进入门坐标，排除其他门。
- 10 增加烈焰人击杀与烈焰棒拾取事件，按掉落配对，防止同一掉落重复计数；箱子棒不计入。
- 09 的 `execute in the_nether` 命令需要维度感知读回；下界平台读不回时按 `invalid_setup` 处理。

## 结论

- 09 的场景起点、受控熔岩源、可搭模空间、下界落点和基础信号已实现；门框浇筑来源证据仍缺，状态只能是 `unverified`。
- 10 的场景声明、装备、初始禁用物和真实要塞模板前置已实现；当前本地母版没有真实要塞证据，状态是 `invalid_setup`，不得伪造结构，也不得安排注定无结构可达性的模型空跑。
