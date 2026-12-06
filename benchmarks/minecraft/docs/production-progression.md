# 资源发展题制作说明（02 / 07 / 08 / 13）

日期：2026-11-14。范围：`src/scenarios/progression.js`、`tasks/catalog.json`、本题合同与本文。该模块只返回声明式初始状态，不联网、不启动服务、不请求模型、不替模型执行动作。

## 接口与状态

```js
export function buildScenario(taskId, instance, context)
```

- 只处理 `02_bed_and_beef`、`07_iron_pickaxe`、`08_diamond`、`13_workshop`；其他 ID 返回 `null`。
- `instance` 支持 `default` 与 `mirror`；`mirror` 只把场景整体沿 x 轴平移 16 格，不代表不同地形种子。
- `context` 接受 `{player, tag}`，默认 `Skill_Agent` / `benchmark_target`；本模块没有需要延迟激活的敌人，因此四题都不使用 `activateCommands`。
- 返回对象固定包含 `origin`、`respawn`、`dimension`、`bounds`、`inventory`、`equipment`、`blocks`、`commands`、`activateCommands`、`checks`、`signals`、`templateRequirements`、`furnace`、`limits`。
- 四题均为 `implemented`（仅有代码），不是 `model_verified`；本轮没有启动游戏或调用 `.env` 模型。

公共布景层需要按以下顺序工作：恢复母版 → 执行准备命令 → 放置 `blocks` → 装备 `equipment` 并读回 → 执行起点 `checks` → 清零/核验库存与成就 → 开始计时。若实际层采用“先 blocks 后 commands”，本模块的 commands 也会重建关键资源，因此两种顺序都能得到同一最终状态；但 commands 里的 `fill air` 必须保持在资源 setblock 之前。

四题都在场景边界加 y=100..102 的 `bedrock` 墙（02/07/13 为 x=0/maxX、z=0/32；08 为 x=0/maxX、z=0/48），避免玩家跌出布景；这些墙是不可采的边界，不是任务资源。

## 02_bed_and_beef

### 起点布局

| 项目 | 默认实例 | 说明 |
|---|---|---|
| origin | `[4.5, 100, 4.5]` | mirror 时 x + 16 |
| respawn | `[4, 100, 4]` | 整数方块坐标 |
| bounds | `[0,95,0]` 到 `[48,112,32]` | mirror 时 max x = 64 |
| 地板 | y=99 全铺 `bedrock` | 不可采基础地板，避免旧石头地板被当成资源 |
| 树 | x=12/18/24/30, z=8；每棵 3 根 `oak_log` + 3×3 持久树叶 | 12 根原木 |
| 石头 | x=20..23, z=16..18, y=100 | 12 块 `stone`，用石镐采出圆石 |
| 牛 | 10 只 `benchmark_beef_cow`，x=7..25, z=25 | NoAI、持久化；每只至少掉 1 生牛肉 |
| 羊 | 4 只 `benchmark_wool_sheep`，x=30..36, z=20 | 强制白色、未剪毛；每只至少 1 羊毛 |

初始背包：`shears:1`、`stone_pickaxe:1`、`stone_sword:1`、`bread:3`。不提供原木、木板、羊毛、生/熟牛肉、床、煤/木炭、炉具或工作台。

石镐是必要的：熔炉需要 8 块圆石，只有石剑无法采石。石剑承担基础近战；这仍然满足“给了基础工具、但不给目标成品”的边界。

### 真实工作链

1. 用石剑击杀牛，取得至少 8 块生牛肉；10 只牛的最小掉落合计为 10，随机性不会卡死。
2. 用石镐采石，取得至少 8 块圆石。
3. 砍树取得原木，合成木板、木棍、工作台和熔炉。
4. 用原木/木板作燃料，把 8 块生牛肉加工成 8 块牛排。
5. 用剪刀剪 4 只白羊，取得至少 4 块白色羊毛；用 3 块羊毛 + 3 块木板制作任意颜色床。

12 根原木可合成 48 块木板，足够工作台、床、工具和燃料；12 块石头足够熔炉和工具。床与牛排互不依赖，验收不能强制先后。

### 证据

- `wool_obtained`：16 种羊毛的 `inventory_changed`，证明实际取得羊毛；场景无初始羊毛、无容器。它不能区分剪毛与击杀掉落，本题合同只要求制作床，不要求特定剪毛动作。若合同改为必须剪毛，需要另加实体交互信号并标为未验证。
- `bed_crafted`：16 种床的 `recipe_crafted` 任一命中，证明实际合成。
- `cooked_beef_obtained`：`inventory_changed` 取得牛排。原版 advancement 没有“炉具产出”触发器，也不能区分炉具、烟熏炉或营火；它证明封闭世界中发生了本局烹饪，但不证明具体炉具。若合同要求必须是炉具产出，公共评测端必须记录玩家放置的熔炉的 `window/act` 输出；否则该分支只能按“本局烹饪”验收。
- 最终库存：`cooked_beef >= 8`，并且任意 `*_bed >= 1`。

## 07_iron_pickaxe

### 起点布局

| 项目 | 默认实例 | 说明 |
|---|---|---|
| origin | `[4.5, 100, 4.5]` | mirror 时 x + 16 |
| bounds | `[0,95,0]` 到 `[48,112,32]` | mirror 时 max x = 64 |
| 地板 | y=99 全铺 `bedrock` | 不可采基础地板 |
| 树 | x=10/16/22/28, z=8；每棵 3 根原木 | 12 根 `oak_log` |
| 石头 | x=8..11, z=14..18, y=100 | 20 块 `stone` |
| 煤 | x=14..17, z=18..19, y=100 | 8 块 `coal_ore` |
| 铁 | x=22..25, z=18..19, y=100 | 8 块 `iron_ore` |

初始背包为空，装备为空，没有工作台、熔炉、木镐、石镐、铁锭或铁镐。

### 真实工作链

原木 → 木板/木棍/工作台 → 木镐 → 采石 → 石镐 → 采煤/铁 → 熔炉 → 烧铁 → 3 铁锭 + 2 木棍 → 铁镐。资源数量：12 原木、20 石头、8 煤、8 铁，均高于最低需求。

合同要求空包，因此本题不预给食物；30分钟试跑必须观察饥饿风险，不能为了救场在开跑后补食物。

### 证据

- `iron_ingot_obtained`：`inventory_changed` 取得铁锭，作为封闭世界冶炼链的必要中间证据。
- `iron_pickaxe_crafted`：`recipe_crafted` 配方 `minecraft:iron_pickaxe`。
- 最终库存：`iron_pickaxe >= 1`。
- 这是受控地表资源展廊，不代表自然矿洞、矿脉生成或野外找矿；文档和报告必须保留这个限制。

## 08_diamond

### 起点布局

| 项目 | 默认实例 | 说明 |
|---|---|---|
| origin | `[4.5, 100, 4.5]` | mirror 时 x + 16 |
| bounds | `[0,85,0]` 到 `[128,112,48]` | mirror 时 max x = 144 |
| 基础地板 | x=0..128, y=99, z=0..48 铺 `bedrock` | 不可采基础地板，防止从出生平台或山体边缘跌入虚空；楼梯随后穿过该层 |
| 山体 | x=40..100, y=88..102, z=8..40 填 `stone` | 控制体积在 `/fill` 上限内 |
| 入口 | x=40..41, y=100..101, z=23..25 空气；桥头两支火把 | 从出生点需要主动寻找 |
| 楼梯 | 10 级下行，x=40+2i, y=100-i, z=23..25 | 最终到 y=90 |
| 主巷道 | x=62..74, y=90..92, z=23..25 | 连接楼梯与矿室 |
| 矿室 | x=66..74, y=90..94, z=20..30 | 墙边有深层钻石矿 |
| 钻石墙 | x=75, y=89..92, z=22..28 为 `deepslate`；其中 y=90..91、z=24..26 为 6 块 `deepslate_diamond_ore` | 不在出生点视野内 |

初始背包：`iron_pickaxe:1`、`cooked_beef:8`、`torch:16`、`cobblestone:32`。装备：铁头盔、铁胸甲、铁护腿、铁靴，四件都由公共布景层实际穿戴并读回。

大范围清空按 24 格宽分块执行，避免单条 `/fill` 超过原版 32768 方块上限；山体填充为 61×15×33，低于该上限。

### 证据

- `diamond_obtained`：`inventory_changed` 取得钻石。起点无钻石、无箱子、无其他钻石来源，因此这是封闭世界中的必要条件。
- 验收端还应核对至少一个已知钻石矿位置不再是 `deepslate_diamond_ore`，或收到该坐标的真实 `dig` 响应；只核最终钻石数量不足以证明来自挖矿。
- 最终库存：`diamond >= 1`。
- 这是人工控制的矿区，不是自然矿洞生成声明；探索工作是真实的：入口远离出生点、需要下楼梯、照明和判断矿壁。

## 13_workshop

### 起点布局

| 项目 | 默认实例 | 说明 |
|---|---|---|
| origin | `[4.5, 100, 4.5]` | mirror 时 x + 16 |
| bounds | `[0,95,0]` 到 `[48,112,32]` | mirror 时 max x = 64 |
| 地板 | y=99 全铺 `bedrock` | 不可采基础地板 |
| 工坊 | x=15..25, z=5..15, y=100..103 石砖墙；y=104 屋顶 | 出生点在建筑外，能看到建筑 |
| 门洞 | x=15, z=9..10, y=100..101 | 玩家自行进入 |
| 窗 | x=25, y=101..102, z=8..12 玻璃板 | 仅采光，不是任务资源 |
| 高炉 | `[17,100,10]` `blast_furnace` | 准备期 `data merge block ... {Items:[]}` 清空物品；新放置的方块实体没有输出 |
| 工作台 | `[18,100,10]` `crafting_table` | 无预置成品 |
| 灯 | `[20,103,10]` `lantern` | 室内照明 |

初始背包：`iron_ore:8`、`coal:8`；无铁锭、无铁靴、无食物。`furnace` 字段声明指定高炉位置，供网关只对该炉具记录产出。

### 真实工作链

进入工坊 → 把铁矿和煤放入高炉 → 实际取出至少 4 个铁锭 → 用工作台制作铁靴 → 持有铁靴。8 铁矿和 8 煤都高于最低需求。

### 证据

- `furnace_output`：网关在指定高炉的 `window/act` 响应中看到 `output` 取出 `iron_ingot`，累计至少 4。
- `iron_boots_crafted`：`recipe_crafted` 配方 `minecraft:iron_boots`。
- 最终库存：`iron_boots >= 1`。
- 不能只核最终铁靴库存，也不能把准备期清空炉具当成玩家操作。

## 检查字段

四题的 `checks` 都是开跑前读回，条目带 `phase: "initial"`：

- `{kind:"block", pos, name}`：关键资源/设施方块存在。
- `{kind:"entity", type, tag, min}`：02的牛、羊数量下限；实体均持久化。
- `{kind:"inventory_absent", items?, patterns?}`：目标成品与前置成品不得预给；`patterns` 只用于 `*_bed`、`*_wool`、`*_diamond_ore` 这类颜色/变体通配。
- `{kind:"dimension", dimension:"minecraft:overworld"}`：四题都在主世界。

目录层新增字段：

- `targetsAny: ["*_bed"]`：02 的任意颜色床在起点必须为零。
- `inventoryAny: [{"pattern":"*_bed","min":1}]`：02 的最终床条件。
- `requires` 中的 `allOf`：02 的床与牛排为无序并行分支，`conditions` 内每一项都必须满足，但不规定先后。

公共评测端必须能读取这些字段；若暂未实现，应返回 `unverified`，不能用固定白色床或最终库存弱代理强行通过。

## 本轮检查与未覆盖项

本轮只做以下离线检查，不启动游戏、不调用模型、不下载依赖、不增加测试套件：

- `node --check` 检查场景模块语法。
- JSON 解析检查目录与全部任务 ID。
- 直接调用 `buildScenario` 检查四题返回对象、非本模块返回 `null`、`default/mirror` 坐标与 `respawn` 整数。
- 检查起点没有目标成品、命令不含 `give`/`gamemode`/`advancement grant`，`blocks` 与关键命令一致。

实际结果（2026-11-14）：

- `node --check benchmarks/minecraft/src/scenarios/progression.js` 通过。
- 目录为 10 题、10 个唯一 ID，预算与计划一致；计划内 5 题仍标 `planned`，本模块 4 题与既有 01 标 `implemented`。
- 四题 × `default/mirror` 共 8 个返回对象均包含全部接口字段；`respawn` 为整数且等于 `origin` 向下取整；非本模块 ID 全部返回 `null`。
- 最大单条 `/fill` 体积为 30576，低于原版 32768 上限；02 的 12 原木/12 石头、07 的 12 原木/20 石头/8 煤/8 铁、08 的 6 块深层钻石矿、13 的高炉/工作台数量均与文档一致。
- 起点目标成品、禁止方块/物品和禁止命令检查通过；`--plan` 对四题的两实例/两代理组合可正常生成。
- 未运行现有测试套件；旧测试中的 14 题与 fixture 数量断言按计划由主对话更新。

未覆盖：真服方块/实体读回、`/fill` 逐条命令接受性、advancement JSON 在 1.21.11 数据包中的加载、`data merge block` 清空高炉、实际寻路与模型成功率。上述任一项都不能用本轮离线结果冒充 `model_verified`。

## 集成缺口

- 主对话的 `src/live.js` 需要按 `task.scenario` 分发到 `scenarios/progression.js`，并落实 `commands`、`blocks`、`equipment`、`checks`、`signals`、`furnace`。旧 `fixtures.js` 的 07/13 路径应让位于新场景，01 的既有路径可暂时保留。
- `src/evaluator.js` 需要支持 `allOf`、`targetsAny`、`inventoryAny`，并把 `signals` 的事件键映射为可验收事件；否则 02 的任意颜色床与并行分支会返回 `unverified`。
- `src/gateway.js` 需要记录真实 `dig`、玩家自建熔炉 `window/act` 和 advancement 触发；否则 02/08 只能证明“物品出现”，不能证明“实际加工/挖矿”。
- 当前 `cli.js --list` 仍用 `fixture` 判断实现状态，所以 02/08 会暂时显示为 `planned`；主对话应改为读取 `status`/`scenario`。本模块保留 01/07/13 的 `fixture` 字段只是为了旧路径兼容，场景分发应优先使用 `scenario`。
- 现有测试中关于 14 题和 fixture 数量的断言会因本轮目录收缩而过期，由主对话按计划更新；本模块不修改测试文件。

