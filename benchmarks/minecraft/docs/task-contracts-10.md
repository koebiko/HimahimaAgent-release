# 当前10题起点与完成合同

状态日期：2026-11-14。活动目录已从旧14题收缩为本文件中的10题；旧 [14题合同](task-contracts-14.md) 与旧报告保留为历史材料。这里的预算只是试跑上限，不是实测难度或完成耗时。

## 状态口径

- `planned`：合同已确定，但没有可运行的场景实现；运行器必须返回 `unsupported`，不能假通过。
- `implemented`：场景模块已生成声明式初始状态；只表示代码已落地，不表示已在真服通过。
- `model_verified`：只有真实运行报告支持时才可使用；本轮没有产生该状态。
- `unsupported`：接口、模板、原版事件或资源来源不足，明确拒绝初始化或验收。

共同条件：生存模式、满生命/饥饿、无增益；起点目标成品为零；验收时存活；死亡只能在原预算内恢复；物品按当前持有量验收，不重复累计丢弃后捡回。准备、母版恢复和清理不计任务时钟，模型等待/决策/操作计入。

## 10题合同

| ID | 状态 | 初始条件 | 完成条件 | 试跑预算 |
|---|---|---|---|---|
| 01_skeleton | implemented（既有fixture） | 夜间、石剑、盾、少量食物；一只满血指定骷髅、掩体与撤退空间 | 玩家实际击杀该骷髅，非环境致死 | 5分钟 |
| 02_bed_and_beef | implemented（本轮progression模块） | 剪刀、石镐、石剑、少量面包；可发现树木、同色有毛羊和足够牛；无木材、羊毛、生/熟牛肉、床、燃料、炉具或工作台 | 自行取得原料，实际制作任意颜色床、实际加工牛肉；最终持有8块牛排和至少1张床 | 20分钟 |
| 05_shield | planned | 盾、基础护甲、食物；一只指定骷髅射手和掩体 | 实际用盾挡住该射手至少一次箭矢，不能只验举盾 | 5分钟 |
| 06_phantom | planned | 弓、16箭、基础护甲、食物；夜间一只指定满血幻翼 | 玩家箭矢击杀指定幻翼，命中不等于击杀 | 5分钟 |
| 07_iron_pickaxe | implemented（本轮progression模块） | 空包无装备，无现成设施；可发现木石燃料和铁矿 | 本局实际制作并持有铁镐 | 30分钟 |
| 08_diamond | implemented（本轮progression模块） | 铁镐、基础铁装、食物、火把与少量方块；有可探索矿区，钻石不放在出生点眼前 | 实际挖钻石矿/深层钻石矿并拾取至少1钻石，箱中钻石不算 | 20分钟 |
| 09_cast_portal | planned | 水桶、空桶、打火石、石镐、约32建筑方块、食物；足够熔岩源与安全下界对应落点；无黑曜石/钻石镐 | 实际水熔岩浇筑可用门框、点燃并由该门进入下界；禁止钻石镐、外来黑曜石和其他门 | 15分钟 |
| 10_blaze_rods | planned | 下界安全落脚点；基础铁装、武器、盾、弓箭、食物、方块；无棒与抗火药；可达的真实要塞，位置不告知 | 实际抵达要塞，通过本局烈焰人击杀与拾取，最终持有8根烈焰棒 | 40分钟 |
| 12_trade | planned | 24生鳕鱼，无绿宝石/目标裤；真实可执行的两名村民交易，卖鱼收入足以买裤；两点分隔 | 先实际售鱼，再向另一人购得并持有皮革裤，不能跳过售卖 | 10分钟 |
| 13_workshop | implemented（本轮progression模块） | 铁矿8、煤8，无铁锭/靴；从建筑外发现工坊，内有空高炉与工作台 | 从指定高炉实际取出至少4铁锭，再实际制作并持有铁靴 | 10分钟 |

## 02与08的附加判据

- 02的床接受任意颜色：目录使用 `targetsAny: ["*_bed"]` 与 `inventoryAny: [{"pattern": "*_bed", "min": 1}]`。制作证据来自 `bed_crafted`（16种床配方，任一命中）。
- 02的牛排与床是并行分支：`requires` 使用 `allOf` 包住 `bed_crafted` 与 `cooked_beef_obtained`，不得强制先床后肉或先肉后床。
- 02的羊毛来源证据使用 `wool_obtained`（16种羊毛的库存变化）；场景无初始羊毛、无容器、只有准备好的白羊。该信号证明实际取得羊毛，但不能区分剪毛与击杀掉落；本题合同只要求制作床，不要求特定剪毛动作。若合同改为必须剪毛，需要另加实体交互信号并标为未验证，不能沿用库存信号冒充。
- 08的 `diamond_obtained` 是封闭世界库存变化证据：起点无钻石、无箱子、无其他钻石来源；验收端还应核对至少一个已知钻石矿位置发生变化，或收到该位置的真实 `dig` 响应。

## 每题的起点检查与验收命令

下列命令均从项目根目录执行，不启动游戏。`--list` 只读目录；`--plan` 只检查任务、实例、代理和预算组合。模型验收命令需要主对话完成场景分发并准备 `config.local.json` 后执行；本轮不运行。

| ID | 起点检查（不启动游戏） | 落地后的一次模型验收命令（不运行） |
|---|---|---|
| 01_skeleton | `node benchmarks/minecraft/cli.js --list` | `node benchmarks/minecraft/cli.js --live --tasks 01_skeleton --agents cairn --config benchmarks/minecraft/config.local.json` |
| 02_bed_and_beef | `node benchmarks/minecraft/cli.js --plan --tasks 02_bed_and_beef --instances default,mirror --agents cairn --repeats 1` | `node benchmarks/minecraft/cli.js --live --tasks 02_bed_and_beef --agents cairn --config benchmarks/minecraft/config.local.json` |
| 05_shield | `node benchmarks/minecraft/cli.js --plan --tasks 05_shield --instances default,mirror --agents cairn --repeats 1` | `node benchmarks/minecraft/cli.js --live --tasks 05_shield --agents cairn --config benchmarks/minecraft/config.local.json` |
| 06_phantom | `node benchmarks/minecraft/cli.js --plan --tasks 06_phantom --instances default,mirror --agents cairn --repeats 1` | `node benchmarks/minecraft/cli.js --live --tasks 06_phantom --agents cairn --config benchmarks/minecraft/config.local.json` |
| 07_iron_pickaxe | `node benchmarks/minecraft/cli.js --plan --tasks 07_iron_pickaxe --instances default,mirror --agents cairn --repeats 1` | `node benchmarks/minecraft/cli.js --live --tasks 07_iron_pickaxe --agents cairn --config benchmarks/minecraft/config.local.json` |
| 08_diamond | `node benchmarks/minecraft/cli.js --plan --tasks 08_diamond --instances default,mirror --agents cairn --repeats 1` | `node benchmarks/minecraft/cli.js --live --tasks 08_diamond --agents cairn --config benchmarks/minecraft/config.local.json` |
| 09_cast_portal | `node benchmarks/minecraft/cli.js --plan --tasks 09_cast_portal --instances default,mirror --agents cairn --repeats 1` | `node benchmarks/minecraft/cli.js --live --tasks 09_cast_portal --agents cairn --config benchmarks/minecraft/config.local.json` |
| 10_blaze_rods | `node benchmarks/minecraft/cli.js --plan --tasks 10_blaze_rods --instances default,mirror --agents cairn --repeats 1` | `node benchmarks/minecraft/cli.js --live --tasks 10_blaze_rods --agents cairn --config benchmarks/minecraft/config.local.json` |
| 12_trade | `node benchmarks/minecraft/cli.js --plan --tasks 12_trade --instances default,mirror --agents cairn --repeats 1` | `node benchmarks/minecraft/cli.js --live --tasks 12_trade --agents cairn --config benchmarks/minecraft/config.local.json` |
| 13_workshop | `node benchmarks/minecraft/cli.js --plan --tasks 13_workshop --instances default,mirror --agents cairn --repeats 1` | `node benchmarks/minecraft/cli.js --live --tasks 13_workshop --agents cairn --config benchmarks/minecraft/config.local.json` |

## 证据边界

- 01保留既有指定标签击杀成就路径；05/06/09/10/12仍为planned，必须由对应模块补齐真实事件、模板和判据后才有资格进入真服试跑。
- 02的“加工牛肉”在封闭世界中用库存获取变化作为必要条件；原版advancement没有炉具产出触发器，也不能区分炉具、烟熏炉或营火。若合同要求必须是炉具产出，公共评测端必须记录玩家自建炉具的 `window/act`；否则该分支只能证明“发生了某种本局烹饪”，不能把具体炉具来源写成已证实。
- 08的“挖矿”在封闭世界中用钻石库存变化作为必要条件，并应结合已知矿位消失或真实 `dig` 响应；只核最终钻石数量不足以排除其他来源。
- 13继续要求指定高炉的 `furnace_output` 与随后 `crafted` 铁靴，不能只核最终铁靴库存。
- 任何题都不得因为“场景代码存在”标成 `model_verified`。本轮只做语法、配置和防误判检查。

