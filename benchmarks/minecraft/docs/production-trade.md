# 12_trade 生产场景

状态：`implemented`（声明式起点已实现，未 `model_verified`）。本模块只生成初始状态与判据声明，不启动服务、不调用模型、不运行游戏。

独占范围：`benchmarks/minecraft/src/scenarios/trade.js` 与本文件。其他 taskId 返回 `null`。

## 来源与改造

沿用 MineExplorer `0019` / JSON `id=1097` 的可执行交易链：

- 保留 24 条生鳕鱼、fisherman 的 6 cod → 1 emerald、leatherworker 的 4 emerald → leather leggings。
- 按 2026-11-14 十题合同移除原实例的 10 个初始绿宝石，改为零初始货币。
- 移除原实例中与交易无关的 birch stairs 与 cornflower 目标，只保留找村民、开交易界面、连续使用两种 offer 的实际工作。
- 两名村民从原实例约 6 格内的紧凑摆放改为分隔点位，仍使用原实例的 `NoAI` 固定村民形式。

**来源边界**：当前工作区未发现 MineExplorer 原始村庄/结构资产或原始初始化命令文件；本模块只复用了交易链、两名 NoAI 村民形式和报价数量。场景地面是合成的石平台，不是原村庄布局；因此“找村民”被压缩为两名村民相隔约 25.6 格的分隔步行（玩家起点到较远村民约 39.5 格），而不是原实例的村庄探索。这个差异保留在 `limits` 中，不能把本场景写成原实例布局的完整复刻。

## 场景布局

默认实例（`instance=default`）：

| 对象 | 坐标 | 说明 |
|---|---|---|
| 玩家起点 | `4.5, 100, 4.5` | 朝向由公共层决定；本模块不声明 rotation |
| fisherman | `18.5, 100, 8.5` | 标签 `trade_fisherman`，plains，level 2 |
| leatherworker | `38.5, 100, 24.5` | 标签 `trade_leatherworker`，plains，level 2 |

两点直线距离约 25.6 格；玩家到 fisherman 约 14.6 格，到 leatherworker 约 39.5 格，必须分别接近两个村民。`mirror` 实例整体 x 偏移 16，边界扩到 `x=64`。

准备命令顺序：

1. `gamerule doDaylightCycle false`、`gamerule doMobSpawning false`、`time set 1000`、`weather clear`、`difficulty normal`，固定白天和晴朗天气，并关闭自然刷怪，避免开放平台夜间刷怪或跑图期间生成流浪商人。
2. `fill 0 99 0 <maxX> 99 32 minecraft:stone` 铺石地板。
3. `fill 0 100 0 <maxX> 112 32 minecraft:air` 清空场景体积。
4. `fill` 四周 `y=100..102` 的 `minecraft:bedrock` 围墙（`x=0`、`x=<maxX>`、`z=0`、`z=32`），限制玩家离开场景。
5. `kill @e[type=!minecraft:player,x=0,y=95,z=0,dx=<maxX>,dy=17,dz=32]` 清除 bounds 内其他实体/掉落物，避免外部村民、物品或绿宝石来源。
6. `summon` 两名村民。

村民均带 `NoAI:1b, Silent:1b, Invulnerable:1b, PersistenceRequired:1b`；不释放 AI，交易不要求村民移动。`NoAI` 只阻止移动，不阻止右键交易。bedrock 围墙与 `kill` 只覆盖声明 bounds；如果 runner 把玩家传送到 bounds 外，或公共世界在 bounds 外仍有村民/箱子/绿宝石，则“唯一绿宝石来源”不成立，应标 `unverified`。

## 初始状态

- 背包精确为 `{ cod: 24 }`。
- 无 `emerald`。
- 无 `leather_leggings`（任务目标的“皮革裤”对应游戏物品 ID `minecraft:leather_leggings`）。
- 可达场景体积 `y=100..112` 内无箱子、掉落物、其他村民或外部绿宝石来源；准备期用 `fill air` 和 `kill` 清理。bounds 外或未清理区域来源需 runner 限制玩家或另行核验。
- 无装备、无工具、无方块奖励。

初始背包由公共布景层整体清空后按声明发放并按精确数量读回；`checks` 另外声明 `emerald` 与 `leather_leggings` 初始必须缺席。

**数量边界**：24 cod 按 6:1 恰好换 4 emerald，裤子恰好 4 emerald；如果模型吃掉或浪费任意 cod，可能不足 4 次售鱼。本场景不额外给食物，也不在开跑后补鱼。这是合同要求的零初始货币/足够收入约束，不是运行时补资源。

## 可执行报价

summon 中的报价使用 1.21.11 的 ItemStack 形式（小写 `count`），并显式钉住价格修正：

```text
fisherman:
  buy  minecraft:cod x6
  sell minecraft:emerald x1
  maxUses 16, xp 0, priceMultiplier 0.0f, demand 0, specialPrice 0

leatherworker:
  buy  minecraft:emerald x4
  sell minecraft:leather_leggings x1
  maxUses 16, xp 0, priceMultiplier 0.0f, demand 0, specialPrice 0
```

每名村民只有这一条报价。`priceMultiplier=0` 且 `demand=0`、`specialPrice=0`，避免需求/声望价格浮动破坏 4 绿宝石的精确预算。

## 经济与顺序证明

1. 初始绿宝石为 0。
2. 唯一绿宝石来源是向 `trade_fisherman` 出售 cod：6 cod → 1 emerald。
3. 24 cod 最多换 4 emerald；皮革裤定价 4 emerald。
4. 因此玩家必须先完成至少 4 次售鱼，才可能完成购买；购买前不存在可用的初始货币，也没有其他绿宝石来源。
5. 最终持有 `leather_leggings >= 1` 是结果条件，但**不能单独作为通过证据**：它不能证明玩家卖过鱼，也不能证明绿宝石来自 fisherman。

经济不可能性是本场景的顺序主约束；实际顺序仍要由两个真实事件的时间戳记录，二者缺一不可。advancement 只负责把两次真实 `villager_trade` 事件分别归因到正确村民，不承担“凭空变出货币”的证明。

上述结论以 bounds 内清理和 runner 不放行外部来源为前提；bounds 外来源未核验时只能标 `unverified`。

## 证据信号

两个信号都使用原版 `minecraft:villager_trade` 触发器，条件区分买入物与村民标签：

| key | conditions | 证明 |
|---|---|---|
| `sold_cod_to_fisherman` | `item=minecraft:emerald`，村民 `Tags:["trade_fisherman"]` 且 profession=fisherman | 从 fisherman 买入至少 1 个 emerald，即完成一次售鱼 |
| `bought_leather_leggings_from_leatherworker` | `item=minecraft:leather_leggings`，村民 `Tags:["trade_leatherworker"]` 且 profession=leatherworker | 从 leatherworker 买入皮革裤 |

两个 advancement 都是无 `display`、无 `parent` 的技术型 root advancement；公共评测端按 `signals[].key` 生成 `data/benchmark/advancement/<key>.json`，查询本局是否触发并记录时间。Minecraft advancement 的 `parent` 只影响显示树，不强制完成顺序；不要给第二个 signal 添加 parent，也不要依赖 parent 做顺序校验。顺序证据来自零初始货币、唯一来源、4 emerald 定价和评测端记录的真实事件时间戳。

不使用 `minecraft:adventure/trade` 作为主信号：它只证明“发生过一次村民交易”，不能区分卖鱼、买裤或交易对象。

注意：`villager_trade` 的 `item` 条件观察**买入物**，不观察付款物。售价 6 cod / 4 emerald 由单报价村民、初始零绿宝石与精确库存共同约束，不由 advancement 的 item 字段直接证明。

## 检查项

`checks` 均为 `phase: "initial"`：

- `inventory_absent`：`emerald`、`leather_leggings` 初始必须为 0。
- `block`：玩家起点与两名村民脚下 `y=99` 均为 `minecraft:stone`。
- `block`：围墙角 `0,100,0` 为 `minecraft:bedrock`，确认边界墙已生成。
- `entity`：`minecraft:villager`，标签 `trade_fisherman`，至少 1 个，位置 `18.5,100,8.5`、半径 2。
- `entity`：`minecraft:villager`，标签 `trade_leatherworker`，至少 1 个，位置 `38.5,100,24.5`、半径 2。
- `dimension`：`minecraft:overworld`。

实体检查需要能读取实体标签。`mc-agent-api` 的 `get_entities` 只返回 id/type/name/pos，不返回 NBT 标签；公共 runner 需用 RCON selector（如 `execute if entity @e[type=minecraft:villager,tag=trade_fisherman]`）或 `data get entity` 读回。若只用现有 API，该检查应标为 `unsupported`，不能静默跳过。

最终通过还要求：

- 存活；
- 最终 `leather_leggings >= 1`；
- `sold_cod_to_fisherman` 与 `bought_leather_leggings_from_leatherworker` 两个真实交易信号均触发；
- 评测端记录的真实售鱼事件与购买事件均存在，且时间戳满足售鱼→买裤；零初始货币 + 唯一来源 + 4 emerald 定价用于证明购买不可能先发生，不能替代实际事件或仅凭最终库存通过。

## 公共集成契约

本模块不修改 catalog、runner、evaluator 或 gateway；公共侧接入时应满足：

**Catalog 现状（Agent A 独占，可能继续调整）**：`12_trade` 使用 `inventory: { leather_leggings: 1 }`、`targets: ["leather_leggings"]`，`requires` 当前为 `fish_sold`（cod 24）后接 `leather_leggings_bought`（1）。这些是 catalog 的判据名称，不是本模块的 advancement key；不要把它们误写成 `sold_cod_to_fisherman`。

**Evaluator 现状**：`src/evaluator.js` 的 `TASK_JUDGING['12_trade']` 使用有序 `trade` steps：

1. `{kind:'trade', item:'emerald', paidItem:'cod', count:1}`
2. `{kind:'trade', item:'leather_leggings', count:1}`

并要求 `tradeRevenue: {currency:'emerald', sellItem:'emerald', buyItem:'leather_leggings'}`；`initialAbsent` 为 `emerald`、`leather_leggings`。`evaluateSteps` 按事件数组顺序匹配，`evaluateTradeRevenue` 从卖鱼事件的 `took.emerald`（或 `item=emerald` 的 count）累计收入，从购买事件的 `paid.emerald` 读取成本。若购买事件缺少 `paid.emerald`，会返回 `buy_cost_unverified`，不能通过。

**Runner/Gateway 需要补的桥**：

- runner 按 `signals[].key` 生成 advancement 文件并查询；不要给第二个 signal 加 parent。
- evaluator 当前消费的是 `trade` 事件，不是 advancement 信号。gateway 若归一化 `window/act`，必须从服务端响应生成 `{kind:'trade', item, paid, took, source:'gateway_window'|'server_world_readback', atMs}`；售鱼事件必须带 `paid.cod`（至少 1），并建议带 `took.emerald` 供收入核对；购买事件必须带 `paid.emerald`。不能采信请求里的 count 或模型自报。
- 如果公共侧决定只用 advancement 信号，需在 Agent E 的 evaluator 中增加 advancement→trade 适配；否则本模块两个信号触发也不能直接满足当前 `TASK_JUDGING['12_trade']`。

## 防误判边界

- 初始背包精确匹配，防止预给绿宝石或皮革裤。
- 每名村民只有一条报价，防止用其他 offer 伪造对应物品来源。
- 村民 `Invulnerable`，防止击杀掉落替代交易；村民本来也不掉落绿宝石或皮革裤。
- 不提供出生点附近的箱子、矿石、其他村民或流浪商人，避免外部货币/裤源；准备期 `fill air` 清空可达场景体积 `y=100..112` 的方块，`kill` 清除 bounds 内非玩家实体/掉落物，四周 bedrock 围墙限制玩家离开场景，`doMobSpawning=false` 防止跑图期间生成流浪商人。
- advancement 不使用 parent 做顺序保证；顺序由零初始货币、唯一来源、4 emerald 定价和事件时间戳证明。
- `NoAI` 只阻止移动，不阻止交易；不把 `activateCommands` 用于生成任何目标产物。

## 未验证与集成缺口

以下条件没有真实服务端运行记录，不能写成 `model_verified`：

- summon 的 `Offers` NBT、小写 `count`、`priceMultiplier:0.0f` 等字段是否被 1.21.11 服务端完整接受，需要一次真实布景读回。
- 4 emerald 的精确可负担性依赖价格修正确实被钉住；若服务端改变报价计算，需调整初始 cod 数量或裤子价格并重新取证。
- 当前 `src/live.js` 快照尚未读取 `checks`/`signals`；`src/gateway.js` 尚未归一化村民交易；`src/evaluator.js` 虽有有序 `trade` steps 与 `tradeRevenue`，但不直接消费本模块的 advancement 信号。公共 runner/评测端完成桥接前，售鱼→买裤的顺序证据为 `unverified`。
- `mc-agent-api` 的 `get_entities` 不暴露实体标签；实体起点检查需 RCON 读回。
- 原 MineExplorer 村庄/结构资产未在工作区发现；本场景是合成石平台，探索工作被压缩，不能声称完整复刻原实例布局。
- 24 cod 是精确预算；如果模型吃掉/浪费 cod，任务可能不可解，这是合同约束而非运行时补资源。
- 如果公共层在准备后重新开启自然刷怪，流浪商人或其他村民可能成为外部绿宝石来源；该情况下“唯一来源”只能标 `unverified`，需要运行时实体读回。
- 未运行游戏、未开服务器、未调用 `.env` 模型、未添加依赖、未提交、未建分支。

## 本地检查

仅执行语法与导出形状检查：

```text
node --check benchmarks/minecraft/src/scenarios/trade.js
node --input-type=module -e "import { buildScenario } from './benchmarks/minecraft/src/scenarios/trade.js'; ..."
```

检查点：非 `12_trade` 返回 `null`；`12_trade` 返回 `inventory={cod:24}`、无 `emerald`/`leather_leggings`、两个分隔村民、两个 `villager_trade` 信号、两个 signal 都没有 `parent`；准备命令包含白天固定与 bounds 内实体清理。该检查不启动服务，也不证明真实成交。
