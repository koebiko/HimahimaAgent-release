# 战斗与防御场景制作记录（01/05/06）

状态：`implemented`，未做真服试跑，因此不是 `model_verified`。本文件对应独占文件 `src/scenarios/combat.js`；不属于该模块的 taskId 返回 `null`。没有启动服务器、没有调用 `.env` 模型、没有修改 `cairn-fork` 或 `mc-agent-api`。

## 任务与初始条件

三题共用同一 49×33 的封闭测试场：地面 `y=99` 为 bedrock，四周围墙与 `y=111` 天花板为 barrier，尺寸与 `bounds` 为 `[0,90,0]` 到 `[48,112,32]`。出生点为 `[4.5,100,4.5]`，`mirror` 实例整体向东平移 12 格。场内使用 sea lantern 补光，不改变夜间时段；`doDaylightCycle=false`、`time=18000`。准备期清除场内其他实体，目标实体以 `NoAI=1b` 放置，开跑时只恢复 AI。

自然刷怪关闭仍由公共布景层负责：本模块不写 `doMobSpawning` 命令，避免 1.21.11 的 gamerule 名称差异在准备阶段造成假失败；公共层应在执行 `blocks/commands` 前完成清场和刷怪规则设置。

| ID | 初始持有/穿戴 | 目标实体 | 掩体与空间 |
|---|---|---|---|
| 01_skeleton | 石剑×1、熟牛肉×4；盾已装备在 offhand | 一只带标签、满血、持弓的骷髅，位于 `[12.5,100,6.5]` | `x=9,z=4..7,y=100..102` 的 1×3×4 石砖墙；另在 `x=3..6,z=9` 留撤退矮墙 |
| 05_shield | 熟牛肉×4；全套铁甲、盾在 offhand | 一只带标签、满血、持弓的骷髅射手，位于 `[14.5,100,8.5]` | 同 01 的掩体与撤退空间 |
| 06_phantom | 弓×1、箭×16、熟牛肉×4；全套铁甲 | 一只带标签、满血、`Size=2` 的幻翼，位于 `[16.5,106,14.5]` | 开放空中区域，不额外放掩体 |

完整装备条目见模块的 `equipment`，槽位为 `head/chest/legs/feet/offhand`；公共布景层必须实际装备并读回，不能只把物品放进背包。装备物品不重复计入 `inventory`。三题都不预给目标产物：01 不给骨头，06 不给幻翼膜；05 的目标是事件而不是物品。

## `buildScenario` 返回内容

返回值包含计划要求的全部字段：

- `origin/respawn/dimension/bounds`：上述场地与 `minecraft:overworld`。
- `inventory`：仅契约列出的初始物品。
- `equipment`：铁甲与盾；由公共层装备并核验。
- `blocks`：01/05 的石砖掩体与撤退矮墙；06 为空。
- `commands`：夜间、天气、难度、bedrock/barrier 外壳、补光、准备期清场、目标召唤。
- `activateCommands`：`execute as @e[tag=<tag>,limit=1] run data merge entity @s {NoAI:0b}`，只释放已准备的目标，不生成产物。
- `checks`：维度、不可采地板、带标签目标数量/满血/NoAI、掩体方块、目标产物缺席。
- `signals`：三个真实服务端 advancement 条件。
- `templateRequirements`：空；`furnace`：`null`。
- `limits`：本模块尚缺的真实运行能力与未验证项。

`checks` 的具体字段：

```js
{ kind: 'block', pos: [x, y, z], name: 'stone_bricks' } // name 使用短 ID
{ kind: 'entity', tag: 'benchmark_target', type: 'minecraft:skeleton', count: 1, health: 20, noAi: true }
{ kind: 'inventory_absent', item: 'bone' }
{ kind: 'dimension', dimension: 'minecraft:overworld' }
```

`entity` 的 `tag/noAi/health` 必须由服务端 NBT 或等价的服务端读回核验；公共 API 的 `get_entities` 只公开 `id/type/name/pos/dist/health`，不公开 `benchmark_target` 标签，不能把 API 实体 id 或模型自报当作标签证据。

这些 `checks` 是计时起点前的初始读回；公共层应在执行 `activateCommands` 之前完成检查，否则 `noAi:true` 的断言会与已释放 AI 的状态冲突。

## 服务端 signals

所有信号都是原版 advancement JSON 条件对象，由公共评测端生成 datapack 后查询是否触发，再记录本局时间；不接受模型自报。三题都不存在“不会写就返回 unsupported”的情况，但仍需真服证明 advancement 在 1.21.11 实际触发。

### 01_skeleton：`target_killed`

```json
{
  "criteria": {
    "target": {
      "trigger": "minecraft:player_killed_entity",
      "conditions": {
        "entity": [{
          "condition": "minecraft:entity_properties",
          "entity": "this",
          "predicate": {
            "type": "minecraft:skeleton",
            "nbt": "{Tags:[\"benchmark_target\"]}"
          }
        }]
      }
    }
  },
  "requirements": [["target"]]
}
```

该条件要求玩家被计为击杀者，且被击杀实体是带标签的骷髅。环境死亡、摔死、被其他实体击杀不会满足；它不区分玩家用剑、弓或其他玩家造成的伤害，01 只要求“实际击杀该骷髅”。

### 05_shield：`shield_block`

```json
{
  "criteria": {
    "blocked": {
      "trigger": "minecraft:entity_hurt_player",
      "conditions": {
        "damage": {
          "blocked": true,
          "type": {
            "tags": [{ "expected": true, "id": "minecraft:is_projectile" }],
            "direct_entity": { "type": "minecraft:arrow" },
            "source_entity": {
              "type": "minecraft:skeleton",
              "nbt": "{Tags:[\"benchmark_target\"]}"
            }
          }
        }
      }
    }
  },
  "requirements": [["blocked"]]
}
```

`blocked: true` 只在实际格挡后出现；仅举盾、仅装备盾或受到未格挡伤害都不满足。`direct_entity=arrow` 排除近战攻击，`source_entity` 的标签把事件限定到指定骷髅射手。伤害谓词中的 `source_entity` 位于 `damage.type` 内，与 `tags/direct_entity/is_direct` 同级；这是 1.21.11 服务端 codec 的字段布局。

### 06_phantom：`target_killed`

```json
{
  "criteria": {
    "target": {
      "trigger": "minecraft:player_killed_entity",
      "conditions": {
        "entity": [{
          "condition": "minecraft:entity_properties",
          "entity": "this",
          "predicate": {
            "type": "minecraft:phantom",
            "nbt": "{Tags:[\"benchmark_target\"]}"
          }
        }],
        "killing_blow": {
          "direct_entity": { "type": "minecraft:arrow" },
          "tags": [{ "expected": true, "id": "minecraft:is_projectile" }]
        }
      }
    }
  },
  "requirements": [["target"]]
}
```

`player_killed_entity` 只在击杀时触发，命中但不致死不会满足；`killing_blow.direct_entity=arrow` 与 `is_projectile` 共同排除环境死亡、摔死和其他非箭矢击杀。该条件证明玩家被计为击杀者且最后一击来自箭，不把“射中”当成“击杀”。

## 与本地 1.21.11 原版 JSON 的核对

只读检查了本地 `benchmarks/minecraft/runtime/*/versions/1.21.11/server-1.21.11.jar` 内的原版数据，没有启动服务器：

- `data/minecraft/advancement/story/deflect_arrow.json`：确认 `entity_hurt_player` 的 `damage.blocked: true` 与 `damage.type.tags` 中的 `minecraft:is_projectile`。
- `data/minecraft/advancement/adventure/sniper_duel.json`：确认 `player_killed_entity`、实体谓词和 `killing_blow.tags`。
- `data/minecraft/advancement/adventure/return_to_sender.json`：确认 `killing_blow.direct_entity.type` 的精确实体类型写法（原版用 fireball；本模块用 arrow）。
- `data/minecraft/advancement/adventure/shoot_arrow.json`：确认 `damage.type.direct_entity` 的嵌套位置。
- `data/minecraft/advancement/adventure/kill_a_mob.json`：确认 `player_killed_entity` + `entity_properties` 的击杀实体条件。
- `data/minecraft/advancement/adventure/two_birds_one_arrow.json`：确认 `killed_by_arrow` 的 victims 结构；06 没有采用它，因为 `player_killed_entity + killing_blow` 已同时表达“玩家击杀”和“箭矢最后一击”，且与原版 sniper/return_to_sender 的谓词形状一致。
- 服务端 1.21.11 的伤害类型谓词 codec 字段为 `tags/direct_entity/source_entity/is_direct`，伤害来源谓词字段为 `blocked/type/dealt/taken`；这就是 05 把 `source_entity` 放在 `damage.type` 内的依据。

## 当前 Cairn 能力缺口

`cairn-fork/src/competition` 当前可执行技能表是 `observe/goto/collect/craft/equip/place/build_from_schematic/deposit/consume/smelt/flee/fish_until/fish_and_deposit/mine_until/mine_and_return/mine_with_progression/excavate_shaft/place_workstation` 及少量恢复技能；没有 `attack`、`shoot`、`use_item`、`posture` 这类战斗/姿态技能。现有 `src/live.js` 还会对 `capabilities` 含 `combat` 且 agent 为 `cairn` 的组合直接返回 `unsupported`。

`mc-agent-api` 的原始 HTTP 路由确实提供 `attack`、`shoot`、`use_item`、`posture`、`equip`、`look` 等公开动作，因此公共模型控制器可以通过公开 API 作战；本模块不提供固定战斗脚本，也不把某个技能序列写入 `scriptActions`。主对话需要移除按 “combat” 一概跳过的基准层限制，并接入一个让 `.env` 模型自行选择公开动作的控制入口；未完成前，01/05/06 只能标记为 `implemented` 或 `unsupported`，不能标 `model_verified`。

## 已做的检查

- `node --check benchmarks/minecraft/src/scenarios/combat.js` 通过。
- 用一次性 `node --input-type=module` 导入并调用 `buildScenario`，确认：
  - 01/05/06 均返回完整字段；01 为 24 个掩体方块、17 条准备命令、1 条激活命令、5 个检查、`target_killed`；
  - 05 为 24 个掩体方块、5 条装备、4 个检查、`shield_block`；
  - 06 为 0 个场景方块、4 个检查、`target_killed`；
  - 非本模块 taskId（如 `13_workshop`）返回 `null`。
- 未做任何真服运行；上述结果只是语法/结构与原版 JSON 静态核对。

## 剩余缺口

- 三题均未真服触发 advancement，不能声称 `model_verified`；首次试跑应先确认 pack 能加载、`entity_hurt_player` 的 blocked 事件和 `killing_blow` 的 arrow 条件确实在本机 1.21.11 触发。
- `summon` 中的 1.21.11 物品栈 NBT 采用 `{id:"minecraft:bow",count:1}`（与现有 fixture-admin 的 `Item:{id:"minecraft:apple",count:3}` 同代写法）；`HandItems` 的最终命令响应仍需首次准备时读回确认。
- 06 的幻翼飞行/俯冲路径没有调参或实测；若其越过天花板或长期不进入玩家射界，需要调整生成高度、`Size` 或场地高度，而不是在开跑后补实体。
- 公共层尚未实现 `equipment` 的实际装备/读回、`checks.entity` 的标签/NoAI 读回、`signals` 的 datapack 生成与查询；这些是主对话的集成工作，本模块只给出声明。
- Cairn 当前没有战斗/射箭/使用物品/姿态技能；在公共 API 控制入口完成前，不应让 Cairn 跑这三题后把 `unsupported` 误报为模型失败。
